import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  MANUS_DEFAULT_BASE_URL,
  ManusConfigSetInput,
  ManusConfigStatus,
  type ManusConfigSetInput as ManusConfigSetInputType,
  type ManusConfigStatus as ManusConfigStatusType,
} from "../../shared/contracts/manus";
import { sealGcm, unsealGcm } from "../secretBox";
import {
  describeSecretBackend,
  loadOrCreateProtectedKey,
  protectedDirectory,
  readProtectedFile,
  type SecretBackend,
} from "../secretStore";

const SEALED_AAD = Buffer.from("syn-manus-secret-v1");
const KEY_PURPOSE = "manus-api-key";
const KEY_SCOPE = "manus";

const SealedEnvelopeSchema = z.object({
  version: z.literal(1),
  nonce: z.string().min(1),
  tag: z.string().min(1),
  data: z.string().min(1),
});

const SecretPayloadSchema = z.object({
  apiKey: z.string().min(1).optional(),
  baseUrl: z.string().min(1).default(MANUS_DEFAULT_BASE_URL),
  connectionId: z.string().optional(),
  boundOrigin: z.string().optional(),
  updatedAt: z.string().optional(),
  lastTestedAt: z.string().optional(),
  lastTestOk: z.boolean().optional(),
});
type SecretPayload = z.infer<typeof SecretPayloadSchema>;

export class ManusSecretStoreError extends Error {
  constructor(
    message: string,
    readonly statusCode = 500,
    readonly code = "MANUS_SECRET_STORE_ERROR",
  ) {
    super(message);
    this.name = "ManusSecretStoreError";
  }
}

export function maskManusKeyHint(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length <= 4) return "****";
  if (trimmed.length <= 8) return `****${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function normalizeManusBaseUrl(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return MANUS_DEFAULT_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ManusSecretStoreError(`无效的 Manus Base URL: ${trimmed}`, 400, "MANUS_INVALID_BASE_URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ManusSecretStoreError(
      `Manus Base URL 仅支持 http/https 协议: ${parsed.protocol}`,
      400,
      "MANUS_INVALID_BASE_URL",
    );
  }
  parsed.hash = "";
  return parsed.toString().replace(/\/+$/, "");
}

function writePrivateAtomic(filePath: string, content: string): void {
  protectedDirectory(path.dirname(filePath));
  const tmp = `${filePath}.${randomBytes(10).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
    fs.chmodSync(filePath, 0o600);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function connectionIdFor(payload: SecretPayload) {
  return payload.connectionId ?? createHash("sha256")
    .update(JSON.stringify([payload.baseUrl, payload.updatedAt])).digest("hex");
}

export class ManusSecretStore {
  private readonly resolvedDataDir: string;
  private readonly filePath: string;
  private readonly now: () => Date;

  constructor(dataDir: string, options: { now?: () => Date } = {}) {
    this.resolvedDataDir = path.resolve(dataDir);
    this.filePath = path.join(this.resolvedDataDir, "secrets", "manus.enc.json");
    this.now = options.now ?? (() => new Date());
  }

  getSecretFilePath(): string {
    return this.filePath;
  }

  describeBackend(): SecretBackend {
    return describeSecretBackend({
      dataDir: this.resolvedDataDir,
      purpose: KEY_PURPOSE,
      scope: KEY_SCOPE,
    });
  }

  private readPayload(): SecretPayload {
    let raw: Buffer | undefined;
    try {
      raw = readProtectedFile(this.filePath, true);
    } catch (error) {
      throw new ManusSecretStoreError(
        `读取 Manus 加密凭据文件失败（请检查权限是否为 0600）: ${error instanceof Error ? error.message : String(error)}`,
        500,
        "MANUS_SECRET_UNREADABLE",
      );
    }
    if (!raw) {
      return { baseUrl: MANUS_DEFAULT_BASE_URL };
    }
    let envelope: z.infer<typeof SealedEnvelopeSchema>;
    try {
      envelope = SealedEnvelopeSchema.parse(JSON.parse(raw.toString("utf8")));
    } catch (error) {
      throw new ManusSecretStoreError(
        `Manus 加密凭据文件格式损坏: ${error instanceof Error ? error.message : String(error)}`,
        500,
        "MANUS_SECRET_CORRUPT",
      );
    }
    const { key } = loadOrCreateProtectedKey({
      dataDir: this.resolvedDataDir,
      purpose: KEY_PURPOSE,
      scope: KEY_SCOPE,
      existingCiphertext: true,
    });
    try {
      const plain = unsealGcm(key, envelope, SEALED_AAD).toString("utf8");
      return SecretPayloadSchema.parse(JSON.parse(plain));
    } catch (error) {
      throw new ManusSecretStoreError(
        `无法解密 Manus 凭据，请检查本机密钥库: ${error instanceof Error ? error.message : String(error)}`,
        500,
        "MANUS_SECRET_DECRYPT_FAILED",
      );
    }
  }

  private writePayload(payload: SecretPayload): void {
    const { key } = loadOrCreateProtectedKey({
      dataDir: this.resolvedDataDir,
      purpose: KEY_PURPOSE,
      scope: KEY_SCOPE,
    });
    const { nonceB64, tagB64, dataB64 } = sealGcm(key, JSON.stringify(payload), SEALED_AAD);
    const envelope: z.infer<typeof SealedEnvelopeSchema> = {
      version: 1,
      nonce: nonceB64,
      tag: tagB64,
      data: dataB64,
    };
    writePrivateAtomic(this.filePath, JSON.stringify(envelope) + "\n");
  }

  private toPublicStatus(payload: SecretPayload): ManusConfigStatusType {
    const configured = Boolean(payload.apiKey?.trim());
    return ManusConfigStatus.parse({
      configured,
      ...(configured && payload.apiKey ? { keyHint: maskManusKeyHint(payload.apiKey) } : {}),
      baseUrl: payload.baseUrl || MANUS_DEFAULT_BASE_URL,
      ...(payload.updatedAt ? { updatedAt: payload.updatedAt } : {}),
      ...(payload.lastTestedAt ? { lastTestedAt: payload.lastTestedAt } : {}),
      ...(payload.lastTestOk !== undefined ? { lastTestOk: payload.lastTestOk } : {}),
    });
  }

  getStatus(): ManusConfigStatusType {
    return this.toPublicStatus(this.readPayload());
  }

  getApiKey(): string | undefined {
    return this.readPayload().apiKey?.trim() || undefined;
  }

  getClientConfig(): { apiKey?: string; baseUrl: string; connectionId?: string; boundOrigin?: string; status: ManusConfigStatusType } {
    const payload = this.readPayload();
    return {
      apiKey: payload.apiKey?.trim() || undefined,
      baseUrl: payload.baseUrl || MANUS_DEFAULT_BASE_URL,
      connectionId: payload.apiKey ? connectionIdFor(payload) : undefined,
      boundOrigin: payload.boundOrigin,
      status: this.toPublicStatus(payload),
    };
  }

  updateConfig(rawInput: ManusConfigSetInputType, options: { boundOrigin?: string } = {}): ManusConfigStatusType {
    const input = ManusConfigSetInput.parse(rawInput);
    const current = this.readPayload();
    const nowIso = this.now().toISOString();

    let nextApiKey = current.apiKey;
    if (input.clearKey) {
      nextApiKey = undefined;
    } else if (input.apiKey !== undefined) {
      const trimmed = input.apiKey.trim();
      if (!trimmed) {
        throw new ManusSecretStoreError("API Key 不能为空字符串；如需清除请使用 clearKey", 400, "MANUS_EMPTY_API_KEY");
      }
      nextApiKey = trimmed;
    }

    const nextBaseUrl = input.baseUrl !== undefined ? normalizeManusBaseUrl(input.baseUrl) : current.baseUrl;
    const keyChanged = nextApiKey !== current.apiKey;
    const urlChanged = nextBaseUrl !== current.baseUrl;

    const nextPayload: SecretPayload = {
      ...(nextApiKey ? {
        apiKey: nextApiKey,
        connectionId: keyChanged || urlChanged ? randomBytes(24).toString("base64url") : connectionIdFor(current),
        boundOrigin: options.boundOrigin ?? current.boundOrigin,
      } : {}),
      baseUrl: nextBaseUrl,
      updatedAt: nowIso,
      ...(!keyChanged && !urlChanged && current.lastTestedAt ? { lastTestedAt: current.lastTestedAt } : {}),
      ...(!keyChanged && !urlChanged && current.lastTestOk !== undefined ? { lastTestOk: current.lastTestOk } : {}),
    };

    this.writePayload(nextPayload);
    return this.toPublicStatus(nextPayload);
  }

  recordTestResult(ok: boolean): ManusConfigStatusType {
    const current = this.readPayload();
    const nextPayload: SecretPayload = {
      ...current,
      lastTestedAt: this.now().toISOString(),
      lastTestOk: ok,
    };
    this.writePayload(nextPayload);
    return this.toPublicStatus(nextPayload);
  }
}
