import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sealGcm, unsealGcm, type GcmBoxInput } from "./secretBox";

function rawEncrypt(
  key: Buffer,
  plaintext: Buffer | string,
  aad?: Buffer | string,
): { nonceB64: string; tagB64: string; dataB64: string } {
  const nonce = randomBytes(12);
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

function rawDecrypt(
  key: Buffer,
  nonceB64: string,
  tagB64: string,
  dataB64: string,
  aad?: Buffer | string,
): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(nonceB64, "base64"), {
    authTagLength: 16,
  });
  if (aad !== undefined) {
    decipher.setAAD(typeof aad === "string" ? Buffer.from(aad) : aad);
  }
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]);
}

describe("L2 secretBox 9-format backward compatibility & round-trip", () => {
  it("losslessly decrypts all 9 legacy on-disk AES-256-GCM formats produced by raw createCipheriv", () => {
    const key = randomBytes(32);

    // 1) secretStore wrapped key ({ kind: "wrapped", nonce, tag, data }, AAD = slot)
    const slot = JSON.stringify(["account-vault", "/tmp/syn-data"]);
    const wrappedSecret = randomBytes(32);
    const enc1 = rawEncrypt(key, wrappedSecret, slot);
    const box1 = { kind: "wrapped" as const, nonce: enc1.nonceB64, tag: enc1.tagB64, data: enc1.dataB64 };
    expect(unsealGcm(key, box1, slot).equals(wrappedSecret)).toBe(true);

    // 2) accountVault ({ v: 1, nonce, tag, data }, AAD = "syn-account-vault-v1")
    const vaultPayload = JSON.stringify({ sequence: 3, entries: [{ provider: "codex", accountId: "a@example.test" }] });
    const enc2 = rawEncrypt(key, vaultPayload, Buffer.from("syn-account-vault-v1"));
    const box2 = { v: 1, nonce: enc2.nonceB64, tag: enc2.tagB64, data: enc2.dataB64 };
    expect(unsealGcm(key, box2, "syn-account-vault-v1").toString("utf8")).toBe(vaultPayload);

    // 3) mcpVault ({ v: 1, nonce, tag, data }, AAD = "syn-mcp-vault-v1")
    const mcpVaultPayload = JSON.stringify({ "srv-1": { accessToken: "tok-xyz", updatedAt: 1730000000 } });
    const enc3 = rawEncrypt(key, mcpVaultPayload, Buffer.from("syn-mcp-vault-v1"));
    const box3 = { v: 1, nonce: enc3.nonceB64, tag: enc3.tagB64, data: enc3.dataB64 };
    expect(unsealGcm(key, box3, Buffer.from("syn-mcp-vault-v1")).toString("utf8")).toBe(mcpVaultPayload);

    // 4) magpieCutover ({ v: 1, nonce, tag, data }, AAD = "syn-magpie-cold-backup-v1:<file>")
    const cutoverBytes = Buffer.from('{"providers":[{"id":"antigravity"}]}', "utf8");
    const cutoverAad = "syn-magpie-cold-backup-v1:providers.json";
    const enc4 = rawEncrypt(key, cutoverBytes, Buffer.from(cutoverAad));
    const box4 = { v: 1, nonce: enc4.nonceB64, tag: enc4.tagB64, data: enc4.dataB64 };
    expect(unsealGcm(key, box4, cutoverAad).equals(cutoverBytes)).toBe(true);

    // 5) authStore ({ alg: "aes-256-gcm", iv, tag, ciphertext }, AAD = caller)
    const caller = "desktop";
    const callerToken = "syn_desktop_token_value_12345";
    const enc5 = rawEncrypt(key, callerToken, caller);
    const box5 = { alg: "aes-256-gcm", iv: enc5.nonceB64, tag: enc5.tagB64, ciphertext: enc5.dataB64 };
    expect(unsealGcm(key, box5, caller).toString("utf8")).toBe(callerToken);

    // 6) mcpRegistry ({ id, iv, tag, ciphertext }, AAD = row.id)
    const rowId = randomUUID();
    const mcpRowPayload = JSON.stringify({ id: rowId, name: "obsidian", transport: { type: "stdio", command: "npx" } });
    const enc6 = rawEncrypt(key, mcpRowPayload, Buffer.from(rowId));
    const box6 = { id: rowId, iv: enc6.nonceB64, tag: enc6.tagB64, ciphertext: enc6.dataB64 };
    expect(unsealGcm(key, box6, rowId).toString("utf8")).toBe(mcpRowPayload);

    // 7) feishuEvents ({ nonce, tag, data }, AAD = "syn-feishu-events-v1")
    const feishuPayload = JSON.stringify({ webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/abc", signingSecret: "sec" });
    const enc7 = rawEncrypt(key, feishuPayload, Buffer.from("syn-feishu-events-v1"));
    const box7 = { nonce: enc7.nonceB64, tag: enc7.tagB64, data: enc7.dataB64 };
    expect(unsealGcm(key, box7, "syn-feishu-events-v1").toString("utf8")).toBe(feishuPayload);

    // 8) checkin/credentialStore ({ version: 1, nonce, tag, data }, AAD = "syn-checkin-credentials-v1")
    const checkinPayload = JSON.stringify({ siteA: { cookie: "session=abc", token: "tk" } });
    const enc8 = rawEncrypt(key, checkinPayload, Buffer.from("syn-checkin-credentials-v1"));
    const box8 = { version: 1, nonce: enc8.nonceB64, tag: enc8.tagB64, data: enc8.dataB64 };
    expect(unsealGcm(key, box8, Buffer.from("syn-checkin-credentials-v1")).toString("utf8")).toBe(checkinPayload);

    // 9) settingsMcp ({ iv, tag, ciphertext }, NO AAD)
    const opsCredsPayload = JSON.stringify({ feishuWebhookUrl: "https://open.feishu.cn/hook/xyz", sentryToken: "sntrys_123" });
    const enc9 = rawEncrypt(key, opsCredsPayload);
    const box9 = { iv: enc9.nonceB64, tag: enc9.tagB64, ciphertext: enc9.dataB64 };
    expect(unsealGcm(key, box9).toString("utf8")).toBe(opsCredsPayload);
  });

  it("round-trips sealGcm through raw createDecipheriv with string AAD, Buffer AAD, no AAD, binary, unicode, and empty payloads", () => {
    const key = randomBytes(32);

    const s1 = sealGcm(key, "hello 世界 🔐", "aad-string");
    expect(rawDecrypt(key, s1.nonceB64, s1.tagB64, s1.dataB64, "aad-string").toString("utf8")).toBe("hello 世界 🔐");

    const bin = randomBytes(64);
    const aadBuf = Buffer.from("aad-buffer");
    const s2 = sealGcm(key, bin, aadBuf);
    expect(rawDecrypt(key, s2.nonceB64, s2.tagB64, s2.dataB64, aadBuf).equals(bin)).toBe(true);

    const s3 = sealGcm(key, Buffer.alloc(0));
    expect(rawDecrypt(key, s3.nonceB64, s3.tagB64, s3.dataB64).length).toBe(0);
    expect(unsealGcm(key, { iv: s3.nonceB64, tag: s3.tagB64, ciphertext: s3.dataB64 }).length).toBe(0);
  });

  it("rejects wrong key, wrong/missing AAD, tampered tag/ciphertext, bad lengths, unsupported alg, and malformed envelopes", () => {
    const key = randomBytes(32);
    const wrongKey = randomBytes(32);
    const sealed = sealGcm(key, "secret-payload", "expected-aad");
    const validBox: GcmBoxInput = { nonce: sealed.nonceB64, tag: sealed.tagB64, data: sealed.dataB64 };

    // Wrong key & invalid key lengths
    expect(() => unsealGcm(wrongKey, validBox, "expected-aad")).toThrow();
    expect(() => unsealGcm(Buffer.alloc(16), validBox, "expected-aad")).toThrow(/32-byte key/);
    expect(() => sealGcm(Buffer.alloc(31), "x")).toThrow(/32-byte key/);

    // Wrong AAD, missing AAD, unexpected AAD
    expect(() => unsealGcm(key, validBox, "wrong-aad")).toThrow();
    expect(() => unsealGcm(key, validBox)).toThrow();
    const noAad = sealGcm(key, "plain");
    expect(() => unsealGcm(key, { nonce: noAad.nonceB64, tag: noAad.tagB64, data: noAad.dataB64 }, "extra-aad")).toThrow();

    // Tampered tag, ciphertext, nonce
    const badTag = Buffer.from(sealed.tagB64, "base64");
    badTag[0] ^= 0xff;
    expect(() => unsealGcm(key, { ...validBox, tag: badTag.toString("base64") }, "expected-aad")).toThrow();

    const badData = Buffer.from(sealed.dataB64, "base64");
    badData[0] ^= 0xff;
    expect(() => unsealGcm(key, { ...validBox, data: badData.toString("base64") }, "expected-aad")).toThrow();

    const badNonce = Buffer.from(sealed.nonceB64, "base64");
    badNonce[0] ^= 0xff;
    expect(() => unsealGcm(key, { ...validBox, nonce: badNonce.toString("base64") }, "expected-aad")).toThrow();

    // Bad nonce/tag lengths
    expect(() =>
      unsealGcm(key, { nonce: randomBytes(16).toString("base64"), tag: sealed.tagB64, data: sealed.dataB64 }, "expected-aad"),
    ).toThrow(/Invalid GCM nonce or auth tag length/);
    expect(() =>
      unsealGcm(key, { nonce: sealed.nonceB64, tag: randomBytes(12).toString("base64"), data: sealed.dataB64 }, "expected-aad"),
    ).toThrow(/Invalid GCM nonce or auth tag length/);

    // Unsupported alg
    expect(() => unsealGcm(key, { ...validBox, alg: "aes-128-gcm" }, "expected-aad")).toThrow(
      /Unsupported cipher algorithm/,
    );

    // Missing envelope fields
    expect(() => unsealGcm(key, { tag: sealed.tagB64, data: sealed.dataB64 }, "expected-aad")).toThrow(
      /Invalid GCM ciphertext envelope/,
    );
    expect(() => unsealGcm(key, { nonce: sealed.nonceB64, tag: sealed.tagB64 }, "expected-aad")).toThrow(
      /Invalid GCM ciphertext envelope/,
    );
  });
});
