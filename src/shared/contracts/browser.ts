import { z } from "zod";

export const DEFAULT_BROWSER_SPACES = [
  { spaceId: "research", name: "日常调研" },
  { spaceId: "social", name: "社媒内容" },
  { spaceId: "dev", name: "开发调试" },
] as const;

export const BROWSER_PARTITION_PREFIX = "persist:syn-space-";
export const BROWSER_COOKIE_AUDIT_MAX_ENTRIES = 500;
export const BROWSER_COOKIE_AUDIT_MAX_BYTES = 512 * 1024;
export const BROWSER_SPACES_MAX_COUNT = 32;
export const BROWSER_CAPABILITIES_VERSION = 2 as const;

export function buildBrowserSpacePartition(spaceId: string): string {
  return `${BROWSER_PARTITION_PREFIX}${spaceId}`;
}

export const BrowserBoundsSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type BrowserBounds = z.infer<typeof BrowserBoundsSchema>;

export const BrowserControlModeSchema = z.enum(["ai", "human"]);
export type BrowserControlMode = z.infer<typeof BrowserControlModeSchema>;

export const BrowserHumanRequiredReasonSchema = z.enum([
  "captcha",
  "two_factor",
  "payment_blocked",
  "password_domain_blocked",
  "human_takeover",
  "forbidden_protocol",
  "file_picker_required",
  "cross_origin_frame",
]);
export type BrowserHumanRequiredReason = z.infer<typeof BrowserHumanRequiredReasonSchema>;

export const BrowserSpaceActivitySchema = z
  .object({
    status: z.enum(["idle", "running", "paused", "error"]),
    summary: z.string().optional(),
    stepIndex: z.number().int().nonnegative().optional(),
    totalSteps: z.number().int().positive().optional(),
    updatedAt: z.string(),
  })
  .meta({ id: "BrowserSpaceActivity" });
export type BrowserSpaceActivity = z.infer<typeof BrowserSpaceActivitySchema>;

export const BrowserSpaceSchema = z
  .object({
    spaceId: z.string().min(1),
    name: z.string().min(1),
    partition: z.string().min(1),
    createdAt: z.string(),
    updatedAt: z.string(),
    currentUrl: z.string().optional(),
    title: z.string().optional(),
    isDefault: z.boolean().optional(),
    controlMode: BrowserControlModeSchema.optional(),
    humanRequired: z
      .object({
        reason: z.string(),
        detail: z.string(),
      })
      .nullable()
      .optional(),
    loading: z.boolean().optional(),
    activity: BrowserSpaceActivitySchema.optional(),
    controlEpoch: z.number().int().nonnegative().optional(),
  })
  .meta({ id: "BrowserSpace" });
export type BrowserSpace = z.infer<typeof BrowserSpaceSchema>;

export const BrowserElementNodeSchema = z
  .object({
    ref: z.string().min(1),
    role: z.string(),
    tag: z.string(),
    name: z.string(),
    text: z.string().optional(),
    value: z.string().optional(),
    href: z.string().optional(),
    disabled: z.boolean().optional(),
    checked: z.boolean().optional(),
    bounds: BrowserBoundsSchema.optional(),
    contextKey: z.string().optional(),
    inIframe: z.boolean().optional(),
    inShadow: z.boolean().optional(),
    occluded: z.boolean().optional(),
    crossOriginFrame: z.boolean().optional(),
  })
  .meta({ id: "BrowserElementNode" });
export type BrowserElementNode = z.infer<typeof BrowserElementNodeSchema>;

export const BrowserInspectRequestSchema = z.object({
  spaceId: z.string().min(1).optional(),
  mode: z.enum(["full", "diff", "spaces"]).optional(),
  sinceSnapshotId: z.string().min(1).optional(),
  includeScreenshot: z.boolean().optional(),
  maxElements: z.number().int().positive().max(500).optional(),
  targetClientId: z.string().min(1).optional(),
});
export type BrowserInspectRequest = z.infer<typeof BrowserInspectRequestSchema>;

export const BrowserInspectResultSchema = z.object({
  ok: z.boolean(),
  spaceId: z.string(),
  url: z.string(),
  title: z.string(),
  controlMode: BrowserControlModeSchema,
  snapshotId: z.string(),
  baseSnapshotId: z.string().optional(),
  isDiff: z.boolean(),
  elements: z.array(BrowserElementNodeSchema),
  added: z.array(BrowserElementNodeSchema).optional(),
  removedRefs: z.array(z.string()).optional(),
  changed: z.array(BrowserElementNodeSchema).optional(),
  textExcerpt: z.string(),
  humanRequired: z
    .object({
      reason: BrowserHumanRequiredReasonSchema,
      detail: z.string(),
    })
    .optional(),
  screenshotDataUrl: z.string().optional(),
  blocked: z.boolean().optional(),
  clientId: z.string().optional(),
  spaces: z.array(BrowserSpaceSchema).optional(),
  truncatedDom: z.boolean().optional(),
  truncatedScreenshot: z.boolean().optional(),
  error: z.string().optional(),
  timestamp: z.string(),
});
export type BrowserInspectResult = z.infer<typeof BrowserInspectResultSchema>;

export const BrowserActionStepSchema = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("navigate"), url: z.string().min(1) }),
    z.object({
      type: z.literal("click"),
      ref: z.string().min(1).optional(),
      selector: z.string().min(1).optional(),
      text: z.string().min(1).optional(),
    }),
    z.object({
      type: z.literal("type"),
      ref: z.string().min(1).optional(),
      selector: z.string().min(1).optional(),
      text: z.string(),
      clear: z.boolean().optional(),
      pressEnter: z.boolean().optional(),
    }),
    z.object({
      type: z.literal("select"),
      ref: z.string().min(1).optional(),
      selector: z.string().min(1).optional(),
      value: z.string(),
    }),
    z.object({
      type: z.literal("scroll"),
      direction: z.enum(["up", "down"]),
      amount: z.number().positive().optional(),
      ref: z.string().min(1).optional(),
    }),
    z.object({
      type: z.literal("wait"),
      ms: z.number().nonnegative().max(30000).optional(),
      selector: z.string().min(1).optional(),
    }),
    z.object({ type: z.literal("press"), key: z.string().min(1) }),
    z.object({ type: z.literal("back") }),
    z.object({ type: z.literal("forward") }),
    z.object({ type: z.literal("reload") }),
    z.object({
      type: z.literal("extract"),
      selector: z.string().min(1).optional(),
      expectText: z.string().min(1).optional(),
    }),
  ])
  .meta({ id: "BrowserActionStep" });
export type BrowserActionStep = z.infer<typeof BrowserActionStepSchema>;

export const BrowserStepVerificationSchema = z.enum([
  "verified",
  "dispatched",
  "blocked",
  "uncertain",
]);
export type BrowserStepVerification = z.infer<typeof BrowserStepVerificationSchema>;

export const BrowserActionReceiptSchema = z
  .object({
    actionReceiptId: z.string().min(1),
    idempotencyKey: z.string().optional(),
    deduplicated: z.boolean().optional(),
    stepIndex: z.number().int().nonnegative(),
    stepType: z.string(),
    ok: z.boolean(),
    verification: BrowserStepVerificationSchema.optional(),
    extractedText: z.string().optional(),
    error: z.string().optional(),
    blockedReason: z.string().optional(),
    humanRequired: z
      .object({
        reason: z.string(),
        detail: z.string(),
      })
      .optional(),
    at: z.string(),
  })
  .meta({ id: "BrowserActionReceipt" });
export type BrowserActionReceipt = z.infer<typeof BrowserActionReceiptSchema>;

export const BrowserActTaskSchema = z.object({
  taskId: z.string().min(1),
  spaceId: z.string().min(1),
  steps: z.array(BrowserActionStepSchema).min(1),
  idempotencyKey: z.string().min(1).optional(),
  returnDiff: z.boolean().optional(),
});
export type BrowserActTask = z.infer<typeof BrowserActTaskSchema>;

export const BrowserActTaskStatusSchema = z.enum([
  "completed",
  "deduplicated",
  "human_required",
  "stopped",
  "uncertain",
  "failed",
]);
export type BrowserActTaskStatus = z.infer<typeof BrowserActTaskStatusSchema>;

export const BrowserActTaskResultSchema = z.object({
  taskId: z.string().min(1),
  spaceId: z.string().min(1),
  ok: z.boolean(),
  status: BrowserActTaskStatusSchema,
  actionReceiptId: z.string().min(1),
  deduplicated: z.boolean().optional(),
  receipts: z.array(BrowserActionReceiptSchema),
  url: z.string(),
  title: z.string(),
  controlMode: BrowserControlModeSchema,
  snapshot: BrowserInspectResultSchema.optional(),
  humanRequired: z
    .object({
      reason: z.string(),
      detail: z.string(),
    })
    .optional(),
  error: z.string().optional(),
});
export type BrowserActTaskResult = z.infer<typeof BrowserActTaskResultSchema>;

// Keep BrowserActRequestSchema as a pure z.object (no .refine()) so CLI/MCP .extend() overrides remain safe.
export const BrowserActRequestSchema = z.object({
  spaceId: z.string().min(1).optional(),
  steps: z.array(BrowserActionStepSchema).min(1).optional(),
  tasks: z.array(BrowserActTaskSchema).min(1).max(8).optional(),
  idempotencyKey: z.string().min(1).optional(),
  returnDiff: z.boolean().optional(),
  targetClientId: z.string().min(1).optional(),
});
export type BrowserActRequest = z.infer<typeof BrowserActRequestSchema>;

export const BrowserActResultSchema = z.object({
  ok: z.boolean(),
  spaceId: z.string(),
  actionReceiptId: z.string(),
  deduplicated: z.boolean().optional(),
  receipts: z.array(BrowserActionReceiptSchema),
  url: z.string(),
  title: z.string(),
  controlMode: BrowserControlModeSchema,
  snapshot: BrowserInspectResultSchema.optional(),
  humanRequired: z
    .object({
      reason: z.string(),
      detail: z.string(),
    })
    .optional(),
  error: z.string().optional(),
  clientId: z.string().optional(),
  tasks: z.array(BrowserActTaskResultSchema).optional(),
  truncatedDom: z.boolean().optional(),
  truncatedScreenshot: z.boolean().optional(),
});
export type BrowserActResult = z.infer<typeof BrowserActResultSchema>;

export function resolveSingleTaskIdempotencyKey(topIdempotencyKey?: string): string | undefined {
  const trimmed = topIdempotencyKey?.trim();
  return trimmed ? `${trimmed}::single` : undefined;
}

export function resolveBatchTaskIdempotencyKey(
  task: Pick<BrowserActTask, "taskId" | "idempotencyKey">,
  topIdempotencyKey?: string,
): string | undefined {
  const explicit = task.idempotencyKey?.trim();
  if (explicit) return explicit;
  const top = topIdempotencyKey?.trim();
  return top ? `${top}::${task.taskId}` : undefined;
}

export function validateBrowserActRequest(
  req: BrowserActRequest,
): { ok: true; mode: "single" | "multi" } | { ok: false; error: string } {
  const hasSteps = Array.isArray(req.steps) && req.steps.length > 0;
  const hasTasks = Array.isArray(req.tasks) && req.tasks.length > 0;
  if (!hasSteps && !hasTasks) {
    return { ok: false, error: "INVALID_ACT_REQUEST: 必须提供 steps 或 tasks（且不能为空）" };
  }
  if (hasSteps && hasTasks) {
    return { ok: false, error: "INVALID_ACT_REQUEST: steps 与 tasks 不能同时传入" };
  }
  if (hasTasks && req.tasks) {
    if (req.tasks.length > 8) {
      return { ok: false, error: "INVALID_ACT_REQUEST: tasks 最多允许 8 个子任务" };
    }
    const seenTaskIds = new Set<string>();
    const seenKeys = new Set<string>();
    const topKey = req.idempotencyKey?.trim() || undefined;
    if (topKey) seenKeys.add(topKey);
    for (const task of req.tasks) {
      const taskId = task.taskId?.trim();
      if (!taskId) {
        return { ok: false, error: "INVALID_ACT_REQUEST: tasks 中存在空的 taskId" };
      }
      if (seenTaskIds.has(taskId)) {
        return { ok: false, error: `INVALID_ACT_REQUEST: tasks 中存在重复的 taskId: ${taskId}` };
      }
      seenTaskIds.add(taskId);
      if (!Array.isArray(task.steps) || task.steps.length === 0) {
        return { ok: false, error: `INVALID_ACT_REQUEST: 子任务 ${taskId} 缺少有效 steps` };
      }
      const effectiveKey = resolveBatchTaskIdempotencyKey(task, topKey);
      if (effectiveKey) {
        if (seenKeys.has(effectiveKey)) {
          return {
            ok: false,
            error: `INVALID_ACT_REQUEST: 同一批次内存在重复的幂等键: ${effectiveKey}`,
          };
        }
        seenKeys.add(effectiveKey);
      }
    }
    return { ok: true, mode: "multi" };
  }
  return { ok: true, mode: "single" };
}

function canonicalizeValue(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item === undefined ? null : item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeValue(v)}`).join(",")}}`;
}

function encodeUtf8Bytes(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let codePoint = input.charCodeAt(i);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoint = ((codePoint - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (codePoint < 0x80) {
      bytes.push(codePoint);
    } else if (codePoint < 0x800) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint < 0x10000) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(input: string): string {
  const data = encodeUtf8Bytes(input);
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^
        ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^
        (w[i - 15]! >>> 3);
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^
        ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^
        (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

export function computeBrowserIdempotencyDigest(payload: unknown): string {
  return sha256Hex(canonicalizeValue(payload));
}

export function computeBrowserActTaskDigest(input: {
  clientId?: string | null;
  spaceId: string;
  steps: readonly BrowserActionStep[];
  returnDiff?: boolean;
}): string {
  return computeBrowserIdempotencyDigest({
    clientId: input.clientId ?? null,
    spaceId: input.spaceId,
    steps: input.steps,
    returnDiff: Boolean(input.returnDiff),
  });
}

export const BrowserPanelStateSchema = z.object({
  activeSpaceId: z.string(),
  spaces: z.array(BrowserSpaceSchema),
  url: z.string(),
  title: z.string(),
  loading: z.boolean(),
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  controlMode: BrowserControlModeSchema,
  humanRequired: z
    .object({
      reason: z.string(),
      detail: z.string(),
    })
    .nullable()
    .optional(),
  overlayHidden: z.boolean(),
  snapshotDataUrl: z.string().nullable().optional(),
  cookieBridgePort: z.number().int().positive().optional(),
  connectedRelay: z.boolean().optional(),
  runningSpaceCount: z.number().int().nonnegative().optional(),
  stateSeq: z.number().int().nonnegative().optional(),
});
export type BrowserPanelState = z.infer<typeof BrowserPanelStateSchema>;

export const BrowserCookieItemSchema = z.object({
  name: z.string().min(1),
  value: z.string(),
  domain: z.string().min(1),
  path: z.string().optional(),
  secure: z.boolean().optional(),
  httpOnly: z.boolean().optional(),
  sameSite: z.enum(["unspecified", "no_restriction", "lax", "strict"]).optional(),
  expirationDate: z.number().optional(),
});
export type BrowserCookieItem = z.infer<typeof BrowserCookieItemSchema>;

export const BrowserCookieImportRequestSchema = z.object({
  spaceId: z.string().min(1),
  url: z.string().min(1),
  cookies: z.array(BrowserCookieItemSchema),
  source: z.enum(["extension", "paste"]).optional(),
});
export type BrowserCookieImportRequest = z.infer<typeof BrowserCookieImportRequestSchema>;

export const BrowserCookieImportResultSchema = z.object({
  ok: z.boolean(),
  spaceId: z.string(),
  domain: z.string(),
  imported: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  blockedReason: z.string().optional(),
  error: z.string().optional(),
});
export type BrowserCookieImportResult = z.infer<typeof BrowserCookieImportResultSchema>;

export const BrowserWsActionSchema = z.enum([
  "inspect",
  "act",
  "spaces",
  "takeover",
  "stop",
  "cancel",
  "import_cookies",
]);
export type BrowserWsAction = z.infer<typeof BrowserWsActionSchema>;

export const BrowserWsTakeoverPayloadSchema = z.object({
  mode: BrowserControlModeSchema,
  reason: z.string().optional(),
  spaceId: z.string().min(1).optional(),
  stopAll: z.boolean().optional(),
});
export type BrowserWsTakeoverPayload = z.infer<typeof BrowserWsTakeoverPayloadSchema>;

export const BrowserWsStopPayloadSchema = z.object({
  spaceId: z.string().min(1).optional(),
  all: z.boolean().optional(),
  reason: z.string().optional(),
});
export type BrowserWsStopPayload = z.infer<typeof BrowserWsStopPayloadSchema>;

export const BrowserWsCancelPayloadSchema = z.object({
  targetRequestId: z.string().min(1),
});
export type BrowserWsCancelPayload = z.infer<typeof BrowserWsCancelPayloadSchema>;

export const BrowserWsClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("browser:register"),
    clientId: z.string().min(1),
    platform: z.string().optional(),
    label: z.string().optional(),
    capabilitiesVersion: z.number().int().positive().optional(),
    state: BrowserPanelStateSchema.optional(),
  }),
  z.object({
    type: z.literal("browser:state"),
    clientId: z.string().min(1),
    state: BrowserPanelStateSchema,
  }),
  z.object({
    type: z.literal("browser:response"),
    requestId: z.string().min(1),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.string().optional(),
  }),
]);
export type BrowserWsClientMessage = z.infer<typeof BrowserWsClientMessageSchema>;

export const BrowserWsServerMessageSchema = z.object({
  type: z.literal("browser:request"),
  requestId: z.string().min(1),
  action: BrowserWsActionSchema,
  payload: z.unknown().optional(),
});
export type BrowserWsServerMessage = z.infer<typeof BrowserWsServerMessageSchema>;
