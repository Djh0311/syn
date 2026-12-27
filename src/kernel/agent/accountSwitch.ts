import { withOfficialSelection } from "./officialAccounts";
import { isOfficialAccountEntry } from "../../shared/contracts/officialAccounts";
import fs from "node:fs";
import path from "node:path";
import { getAgyNativeRefreshAccount } from "../../adapters/legacy-magpie/agyNativeRefreshState";
import { configHome } from "../../adapters/legacy-magpie/paths";
import { hasTombstone, readTombstones } from "../../adapters/legacy-magpie/tombstones";
import { canonicalAgent, readSelector, type Selector } from "../../infra/gateway/selector";
import { atomic } from "../../infra/gateway/storage";
import type { SwitchThreadAccountResponse, ThreadAccountOverride } from "../../shared/contracts/threadAccountSwitch";
import { LEGACY_PLUGIN_SOURCES, LENNY_SOURCES } from "../../shared/gatewayVaultProtocol";
import {
  attachmentDisplayName,
  foldUserAttachmentMarkers,
  type ThreadRecord,
  type TranscriptItem,
} from "../../shared/protocol";
import { redactImageData, redactSecrets } from "../../shared/redaction";
import type { Entry } from "../acpEntries";
import { loadRuntimeSettings } from "../config";
import { httpError, now } from "../db";
import { DEFAULT_OWN_GATEWAY_URL } from "../gateway/ownGatewayBackend";
import { isAsyncContinuationTurn } from "./asyncContinuation";
import { classifyUserTranscriptItem } from "./userOriginPolicy";
import type { EngineHost } from "./types";

const DEFAULT_BOOTSTRAP_MAX_CHARS = 48_000;
const TOOL_INPUT_CLIP = 600;
const TOOL_OUTPUT_CLIP = 800;

export interface GatewaySwitchCandidateAccount {
  id?: string;
  accountId?: string;
  provider?: string;
  available?: boolean;
  state?: string;
  poolRemoved?: boolean;
  needsReauth?: boolean;
  authState?: string;
  alias?: string;
}

export interface GatewaySwitchSourcePool {
  id: string;
  accounts: readonly GatewaySwitchCandidateAccount[];
}

export type GatewayAccountPoolInput =
  | readonly GatewaySwitchSourcePool[]
  | readonly GatewaySwitchCandidateAccount[];

function sanitizeText(value: string): string {
  return redactSecrets(redactImageData(value)).trim();
}

function summarizeJsonValue(value: unknown, maxChars: number): string {
  if (value === undefined || value === null) return "";
  let raw: string;
  if (typeof value === "string") {
    raw = value;
  } else {
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = String(value);
    }
  }
  const clean = sanitizeText(raw);
  if (!clean) return "";
  return clean.length > maxChars ? clean.slice(0, maxChars) + "...(truncated)" : clean;
}

function formatTranscriptBlock(
  item: TranscriptItem,
  itemIndex: number,
  allItems: readonly TranscriptItem[],
): string | null {
  switch (item.type) {
    case "user": {
      const origin = classifyUserTranscriptItem(item, {
        prevItem: itemIndex > 0 ? allItems[itemIndex - 1] ?? null : null,
        itemIndex,
        isLiveInboundTurn: false,
      });
      if (origin?.kind === "automated") return null;
      const folded = sanitizeText(
        foldUserAttachmentMarkers(item.text, item.attachments, {
          userTextAuthoritative: item.userTextAuthoritative,
          createdBy: item.createdBy,
        }),
      );
      const attachments = (item.attachments ?? []).map((a) => attachmentDisplayName(a)).filter(Boolean);
      const roleTag = origin?.kind === "relayed" ? "[代转]" : "[用户]";
      const parts: string[] = [`## ${roleTag} ${item.createdAt}`];
      if (folded) parts.push(folded);
      if (attachments.length) parts.push(`附件：${attachments.join("、")}`);
      return parts.length > 1 ? parts.join("\n") : null;
    }
    case "thought": {
      const text = sanitizeText(item.text);
      if (!text) return null;
      return `## [思考]\n${text}`;
    }
    case "assistant": {
      const text = sanitizeText(item.text);
      const imageNotes = (item.contentBlocks ?? [])
        .filter((b): b is Extract<NonNullable<typeof item.contentBlocks>[number], { type: "image" }> => b.type === "image")
        .map((b) => `[图片: ${b.attachment.relPath}]`);
      const body = [text, ...imageNotes].filter(Boolean).join("\n");
      if (!body) return null;
      return `## [助手]\n${body}`;
    }
    case "tool_call": {
      const lines = [`## [工具调用] ${sanitizeText(item.title)} (${sanitizeText(item.status)})`];
      const inputSummary = summarizeJsonValue(item.rawInput, TOOL_INPUT_CLIP);
      const outputSummary = summarizeJsonValue(item.rawOutput, TOOL_OUTPUT_CLIP);
      if (inputSummary) lines.push(`参数: ${inputSummary}`);
      if (outputSummary) lines.push(`结果: ${outputSummary}`);
      return lines.join("\n");
    }
    default:
      return null;
  }
}

/**
 * Package Syn's local transcript (`user` + `thought` + `assistant` + `tool_call` summaries)
 * into a structured bootstrap prompt for a fresh backend session after manual account switching.
 */
export function buildAccountSwitchBootstrap(
  items: readonly TranscriptItem[],
  opts?: { previousAccount?: string | null; targetAccount: string; maxChars?: number; mode?: "manual" | "auto" },
): string {
  const maxChars = Math.max(512, Math.floor(opts?.maxChars ?? DEFAULT_BOOTSTRAP_MAX_CHARS));
  const target = sanitizeText(opts?.targetAccount ?? "") || "target-account";
  const previous = opts?.previousAccount ? sanitizeText(opts.previousAccount) : "未知";
  const switchLine =
    opts?.mode === "auto"
      ? `当前对话因原账号额度耗尽已自动切换至账号 \`${target}\`（原账号：\`${previous}\`）。`
      : `当前对话已由用户手动切换至账号 \`${target}\`（原账号：\`${previous}\`）。`;
  const header = [
    "# 对话换号上下文继承（仅供无缝续聊，请勿提及切换机制）",
    switchLine,
    "以下为本对话此前完整的本地上下文记录（含用户原话、思考过程、助手输出与关键工具摘要），请承接已有目标与最新状态继续回复：",
  ].join("\n");

  const blocks = items
    .map((item, idx) => formatTranscriptBlock(item, idx, items))
    .filter((b): b is string => Boolean(b));
  if (!blocks.length) {
    return `${header}\n\n（当前对话暂无历史消息。）`.slice(0, maxChars);
  }

  const body = blocks.join("\n\n");
  const full = `${header}\n\n${body}`;
  if (full.length <= maxChars) return full;

  const available = Math.max(256, maxChars - header.length - 128);
  const headBudget = Math.floor(available * 0.25);
  const tailBudget = Math.max(128, available - headBudget);

  const headBlocks: string[] = [];
  let headChars = 0;
  let headEnd = 0;
  for (let i = 0; i < blocks.length; i++) {
    const blk = blocks[i]!;
    const cost = blk.length + (headBlocks.length ? 2 : 0);
    if (headChars + cost > headBudget) {
      if (!headBlocks.length) {
        headBlocks.push(blk.slice(0, headBudget));
        headEnd = i + 1;
      }
      break;
    }
    headBlocks.push(blk);
    headChars += cost;
    headEnd = i + 1;
  }

  const tailBlocks: string[] = [];
  let tailChars = 0;
  let tailStart = blocks.length;
  for (let i = blocks.length - 1; i >= headEnd; i--) {
    const blk = blocks[i]!;
    const cost = blk.length + (tailBlocks.length ? 2 : 0);
    if (tailChars + cost > tailBudget) {
      if (!tailBlocks.length) {
        tailBlocks.unshift("...(前文截断)\n" + blk.slice(-Math.max(64, tailBudget - 12)));
        tailStart = i;
      }
      break;
    }
    tailBlocks.unshift(blk);
    tailChars += cost;
    tailStart = i;
  }

  const omittedCount = Math.max(0, tailStart - headEnd);
  const divider =
    omittedCount > 0
      ? `\n\n--- [中间 ${omittedCount} 条较早记录已折叠，保留早期目标与近期完整上下文] ---\n\n`
      : "\n\n";
  const assembled = `${header}\n\n${headBlocks.join("\n\n")}${divider}${tailBlocks.join("\n\n")}`;
  return assembled.length > maxChars ? assembled.slice(0, maxChars) : assembled;
}

export function threadSelectorPath(dir: string, threadId: string): string {
  if (!threadId || threadId.includes("/") || threadId.includes("\\") || threadId.includes("..") || threadId.includes("\0")) {
    throw httpError(400, "Invalid threadId");
  }
  return path.join(dir, "modules/conversations/thread-selectors", `${threadId}.json`);
}

function readSelectorSafe(dir: string): Selector {
  try {
    return readSelector(dir);
  } catch {
    return { order: {}, excluded: {}, updatedAt: "" };
  }
}

/**
 * Write a per-thread isolated selector override file (`SYN_SELECTOR_OVERRIDES`)
 * matching `scripts/patch-account-strategy.mjs` and `src/infra/gateway/selector.ts`.
 * Never touches global `modules/account-gateway/selector-overrides.json`.
 */
export function writeThreadSelectorOverride(
  dir: string,
  threadId: string,
  canonicalProvider: "antigravity" | "codex",
  targetAccount: string,
): string {
  const filePath = threadSelectorPath(dir, threadId);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const globalSelector = readSelectorSafe(dir);
  const existingExcluded = globalSelector.excluded[canonicalProvider] ?? [];
  const filteredExcluded = existingExcluded.filter((u) => u.toLowerCase() !== targetAccount.toLowerCase());

  const doc: Selector = {
    order: { [canonicalProvider]: [targetAccount] },
    excluded: { [canonicalProvider]: filteredExcluded },
    strategy: { [canonicalProvider]: "order" },
    locked: { [canonicalProvider]: targetAccount },
    updatedAt: new Date().toISOString(),
  };
  atomic(filePath, JSON.stringify(doc, null, 2));
  return filePath;
}

export function cleanupThreadSelectorOverride(dir: string, threadId: string): void {
  try {
    fs.rmSync(threadSelectorPath(dir, threadId), { force: true });
  } catch {
    /* Best-effort cleanup of per-thread selector file on thread deletion. */
  }
}

/**
 * Resolve the upstream own-gateway origin for a Lenny session proxy.
 */
export function resolveLennyUpstreamGatewayUrl(
  dir: string,
  entry: Pick<Entry, "env">,
  opts?: {
    threadEnv?: NodeJS.ProcessEnv;
    managedEnv?: NodeJS.ProcessEnv;
    hostOwnGatewayUrl?: string;
  },
): string {
  const fromEntryLenny = entry.env?.LENNY_GATEWAY?.trim().replace(/\/v1\/?$/, "");
  const raw = (
    opts?.threadEnv?.SYN_GATEWAY_URL ??
    process.env.SYN_GATEWAY_URL ??
    process.env.SYN_OWN_GATEWAY_URL ??
    entry.env?.SYN_GATEWAY_URL ??
    fromEntryLenny ??
    opts?.hostOwnGatewayUrl ??
    opts?.managedEnv?.SYN_GATEWAY_URL ??
    loadRuntimeSettings(dir).ownGatewayUrl ??
    DEFAULT_OWN_GATEWAY_URL
  ).trim();
  return raw || DEFAULT_OWN_GATEWAY_URL;
}

export function buildThreadAccountEnv(
  dir: string,
  thread: ThreadRecord,
  entry: Pick<Entry, "id">,
  override?: ThreadAccountOverride,
): NodeJS.ProcessEnv {
  if (!override) return {};
  if (entry.id === "agy" || entry.id === "antigravity" || entry.id === "codex") {
    const provider = canonicalAgent(entry.id) as "antigravity" | "codex";
    if (canonicalAgent(override.provider) !== provider) return {};
    const filePath = writeThreadSelectorOverride(dir, thread.threadId, provider, override.account);
    return { SYN_SELECTOR_OVERRIDES: filePath };
  }
  if (entry.id === "lenny") {
    return { SYN_THREAD_ACCOUNT: `${override.provider}:${override.account}` };
  }
  return {};
}

interface NormalizedCandidate {
  provider: string;
  accountId: string;
  poolRemoved?: boolean;
  state?: string;
  needsReauth?: boolean;
  authState?: string;
}

function normalizeGatewayAccounts(input: GatewayAccountPoolInput): NormalizedCandidate[] {
  const out: NormalizedCandidate[] = [];
  for (const item of input) {
    if ("accounts" in item && Array.isArray(item.accounts)) {
      const provider = canonicalAgent(item.id.trim().toLowerCase());
      for (const acc of item.accounts) {
        const accountId = (acc.id ?? acc.accountId ?? "").trim();
        if (!accountId) continue;
        out.push({
          provider,
          accountId,
          poolRemoved: acc.poolRemoved,
          state: acc.state,
          needsReauth: acc.needsReauth,
          authState: acc.authState,
        });
      }
    } else {
      const flat = item as GatewaySwitchCandidateAccount;
      const provider = canonicalAgent((flat.provider ?? "").trim().toLowerCase());
      const accountId = (flat.accountId ?? flat.id ?? "").trim();
      if (!provider || !accountId) continue;
      out.push({
        provider,
        accountId,
        poolRemoved: flat.poolRemoved,
        state: flat.state,
        needsReauth: flat.needsReauth,
        authState: flat.authState,
      });
    }
  }
  return out;
}

function isCandidateAuthInvalid(c: Pick<NormalizedCandidate, "state" | "needsReauth" | "authState">): boolean {
  return c.needsReauth === true || c.authState === "expired" || c.state === "needsLogin";
}

function isAccountBlockedBySelectorOrTombstone(
  dir: string,
  _selector: Selector,
  tombstones: Record<string, string[]>,
  provider: string,
  accountId: string,
): boolean {
  const canonical = canonicalAgent(provider);
  if (hasTombstone(tombstones, canonical, accountId) || hasTombstone(tombstones, provider, accountId)) return true;
  if (canonical === "antigravity" && getAgyNativeRefreshAccount(dir, accountId)?.statusNote === "账号已删除") {
    return true;
  }
  return false;
}

function resolveTargetAccount(
  dir: string,
  entryId: string,
  rawTarget: string,
  gatewayAccounts: GatewayAccountPoolInput,
): { provider: string; accountId: string } {
  const trimmed = rawTarget.trim();
  if (!trimmed) throw httpError(400, "请指定目标账号");

  const candidates = normalizeGatewayAccounts(gatewayAccounts);
  const selector = readSelectorSafe(dir);
  const tombstones = readTombstones(dir);
  const lennySet = new Set<string>(LEGACY_PLUGIN_SOURCES);

  if (
    entryId === "agy" ||
    entryId === "antigravity" ||
    entryId === "codex" ||
    entryId === "devin" ||
    entryId === "devin-cli" ||
    entryId === "factory" ||
    entryId === "droid" ||
    entryId === "cursor" ||
    entryId === "cursor-agent"
  ) {
    const expectedProvider =
      entryId === "devin-cli"
        ? "devin"
        : entryId === "droid"
          ? "factory"
          : entryId === "cursor-agent"
            ? "cursor"
            : canonicalAgent(entryId);
    let targetId = trimmed;
    const colon = trimmed.indexOf(":");
    if (colon > 0) {
      const prefix = canonicalAgent(trimmed.slice(0, colon).trim().toLowerCase());
      if (prefix !== expectedProvider) {
        throw httpError(400, `目标账号来源 ${prefix} 与当前对话入口 ${entryId} 不匹配`);
      }
      targetId = trimmed.slice(colon + 1).trim();
    }
    if (!targetId) throw httpError(400, "请指定目标账号");

    const baseOf = (v: string) => {
      const idx = v.indexOf(" · ");
      return (idx > 0 ? v.slice(0, idx) : v).trim().toLowerCase();
    };
    let matched = candidates.find(
      (c) => c.provider === expectedProvider && c.accountId.toLowerCase() === targetId.toLowerCase(),
    );
    if (!matched && expectedProvider === "devin" && !targetId.includes(" · ")) {
      const baseMatches = candidates.filter((c) => c.provider === "devin" && baseOf(c.accountId) === baseOf(targetId));
      const distinctIds = [...new Map(baseMatches.map((c) => [c.accountId.toLowerCase(), c])).values()];
      if (distinctIds.length > 1) {
        throw httpError(400, `账号 ${targetId} 存在多个 Devin 组织槽位，请指定完整账号名（含组织后缀）`);
      }
      matched = distinctIds[0];
    }
    if (!matched) {
      throw httpError(400, `目标账号 ${targetId} 不在网关 ${expectedProvider} 账号池中`);
    }
    if (isAccountBlockedBySelectorOrTombstone(dir, selector, tombstones, expectedProvider, matched.accountId)) {
      throw httpError(400, `目标账号 ${matched.accountId} 已删除`);
    }
    if ((expectedProvider === "factory" || expectedProvider === "cursor") && (matched.state === "off" || matched.poolRemoved === true)) {
      throw httpError(409, `目标账号 ${matched.accountId} 已停用或移出号池，请先重新启用`);
    }
    if (isCandidateAuthInvalid(matched)) {
      throw httpError(409, "目标账号登录凭据已失效，请先重新登录");
    }
    return { provider: expectedProvider, accountId: matched.accountId };
  }

  // entryId === "lenny"
  let explicitProvider: string | undefined;
  let targetId = trimmed;
  const colon = trimmed.indexOf(":");
  if (colon > 0) {
    const prefix = canonicalAgent(trimmed.slice(0, colon).trim().toLowerCase());
    if (lennySet.has(prefix) || prefix === "antigravity" || prefix === "codex") {
      if (!lennySet.has(prefix)) {
        throw httpError(400, `来源 ${prefix} 不属于 Lenny 聚合池`);
      }
      explicitProvider = prefix;
      targetId = trimmed.slice(colon + 1).trim();
    }
  }
  if (!targetId) throw httpError(400, "请指定目标账号");

  const matchedList = candidates.filter(
    (c) =>
      lennySet.has(c.provider) &&
      (!explicitProvider || c.provider === explicitProvider) &&
      c.accountId.toLowerCase() === targetId.toLowerCase(),
  );
  if (!matchedList.length) {
    throw httpError(400, `目标账号 ${trimmed} 不在 Lenny 网关账号池中`);
  }
  const existingMatches = matchedList.filter(
    (c) => !isAccountBlockedBySelectorOrTombstone(dir, selector, tombstones, c.provider, c.accountId),
  );
  if (!existingMatches.length) {
    throw httpError(400, `目标账号 ${targetId} 已删除`);
  }
  const activeMatches = existingMatches.filter((c) => !isCandidateAuthInvalid(c));
  if (!activeMatches.length) {
    throw httpError(409, "目标账号登录凭据已失效，请先重新登录");
  }
  if (activeMatches.length > 1) {
    const distinctProviders = [...new Set(activeMatches.map((m) => m.provider))];
    if (distinctProviders.length > 1) {
      throw httpError(400, `账号 ${targetId} 同时存在于多个来源（${distinctProviders.join(" / ")}），请使用 provider:account 格式指定`);
    }
  }
  return { provider: activeMatches[0]!.provider, accountId: activeMatches[0]!.accountId };
}

export async function executeThreadAccountSwitch(
  host: EngineHost,
  threadId: string,
  targetAccount: string,
  gatewayAccounts: GatewayAccountPoolInput,
  readItems: () => TranscriptItem[],
): Promise<SwitchThreadAccountResponse> {
  const thread = host.db.thread(threadId);
  if (isOfficialAccountEntry(thread.entryId)) {
    return withOfficialSelection<SwitchThreadAccountResponse>(host, thread.entryId, targetAccount, threadId, async ({ id, previous }) => {
      if (thread.entryId === "opencode") {
        // Native activation is scoped to the integration. Leave all ACP session IDs intact.
        const updated = host.meta.thread(host.db.thread(threadId));
        host.bus.emit({ type: "thread-updated", thread: updated });
        return { thread: updated, previousAccount: previous, account: id, mode: "official_machine_provider" };
      }
      const needsReselect = Boolean(host.meta.getAccountOverride(threadId)?.needsReselect);
      if (previous === id && !needsReselect) throw httpError(409, "该对话已使用这个 OMP 配置");
      if (host.sessions.has(threadId)) await host.cancel(threadId);
      return bootstrapSwitchedThread(host, threadId, "omp", id, previous, readItems());
    });
  }
  if (thread.entryId === "claude" || thread.entryId === "claude-cli") {
    throw httpError(400, "该入口不经过账号网关，不支持手动换号");
  }
  if (!["agy", "antigravity", "codex", "lenny", "devin", "devin-cli", "factory", "droid", "cursor", "cursor-agent"].includes(thread.entryId)) {
    throw httpError(400, "当前入口不支持手动换号");
  }
  const autoResume = host.getAutoResume?.();
  const session = host.sessions?.get(threadId);
  const activelyRunning = Boolean(
    session?.task ||
      (session?.turn && !isAsyncContinuationTurn(session.turn)) ||
      session?.settingConfig ||
      session?.closing ||
      autoResume?.isActivelyAttempting?.(threadId),
  );
  const waitingOnlyAutoResume = Boolean(autoResume?.pending?.(threadId) && !activelyRunning);
  if (activelyRunning || (host.busy(threadId) && !waitingOnlyAutoResume)) {
    throw httpError(409, "对话正在运行中，请先等待完成或取消后再换号");
  }

  const resolved = resolveTargetAccount(host.dir, thread.entryId, targetAccount, gatewayAccounts);
  if (waitingOnlyAutoResume) {
    autoResume?.cancel?.(threadId);
  }
  const previousAccount =
    host.meta.getAccountOverride(threadId)?.account ??
    (host.meta.thread(thread) as { lastRouteAttribution?: { account?: string | null } }).lastRouteAttribution?.account ??
    host.routeBinding.get(threadId)?.account ??
    null;
  const config = host.getRoutePaths()?.config ?? process.env.MAGPIE_CONFIG_DIR ?? configHome;

  // Close any idle cached RPC process so the next turn starts cleanly with the new account env.
  if (host.sessions.has(threadId)) {
    await host.cancel(threadId);
  }

  if (thread.entryId === "lenny") {
    host.meta.setAccountOverride(threadId, {
      provider: resolved.provider,
      account: resolved.accountId,
      switchedAt: now(),
    });
    host.routeBinding.setManualSwitchRoute(threadId, resolved.provider, resolved.accountId, config, "lenny-pool");
    const updatedThread = host.meta.thread(host.db.thread(threadId));
    host.bus.emit({ type: "thread-updated", thread: updatedThread });
    return {
      thread: updatedThread,
      previousAccount,
      account: resolved.accountId,
      mode: "lenny_thread_override",
    };
  }

  const canonicalProvider: "devin" | "factory" | "cursor" | "antigravity" | "codex" =
    thread.entryId === "devin" || thread.entryId === "devin-cli"
      ? "devin"
      : thread.entryId === "factory" || thread.entryId === "droid"
        ? "factory"
        : thread.entryId === "cursor" || thread.entryId === "cursor-agent"
          ? "cursor"
          : (canonicalAgent(thread.entryId) as "antigravity" | "codex");
  return bootstrapSwitchedThread(host, threadId, canonicalProvider, resolved.accountId, previousAccount, readItems());
}

/**
 * Per-thread isolated switch helper for kernel auto-resume (`codex` / `agy` / `antigravity`).
 * Closes any cached ACP session without cancelling AutoResume/queues, writes per-thread
 * `thread-selectors/${threadId}.json`, clears old `acpSessionId`, and packages local history.
 */
export async function applyAutoSwitchForNativeThread(
  host: EngineHost,
  threadId: string,
  canonicalProvider: "antigravity" | "codex",
  targetAccount: string,
  opts?: { previousAccount?: string | null; items?: TranscriptItem[]; status?: "idle" | "running" },
): Promise<SwitchThreadAccountResponse> {
  const thread = host.db.thread(threadId);
  const previousAccount =
    opts?.previousAccount !== undefined
      ? opts.previousAccount
      : (host.meta.getAccountOverride(threadId)?.account ??
          (host.meta.thread(thread) as { lastRouteAttribution?: { account?: string | null } }).lastRouteAttribution?.account ??
          host.routeBinding.get(threadId)?.account ??
          null);
  const cached = host.sessions.get(threadId);
  if (cached) {
    cached.closing = true;
    host.sessions.delete(threadId);
    try {
      await cached.rpc.close();
    } catch (err) {
      console.warn("[accountSwitch] close cached session failed:", err);
      host.retryCleanup.set(threadId, cached.rpc);
    }
  }
  const items = opts?.items ?? host.store.read(threadId);
  return bootstrapSwitchedThread(host, threadId, canonicalProvider, targetAccount, previousAccount, items, {
    status: opts?.status ?? "running",
    mode: "auto",
  });
}

function bootstrapSwitchedThread(
  host: EngineHost,
  threadId: string,
  canonicalProvider: "devin" | "factory" | "cursor" | "omp" | "antigravity" | "codex",
  targetAccount: string,
  previousAccount: string | null,
  items: TranscriptItem[],
  opts?: { status?: "idle" | "running"; mode?: "manual" | "auto" },
): SwitchThreadAccountResponse {
  const config = host.getRoutePaths()?.config ?? process.env.MAGPIE_CONFIG_DIR ?? configHome;
  const bootstrapContext = buildAccountSwitchBootstrap(items, {
    previousAccount,
    targetAccount,
    mode: opts?.mode ?? "manual",
  });
  const official = canonicalProvider === "devin" || canonicalProvider === "factory" || canonicalProvider === "cursor" || canonicalProvider === "omp";
  if (!official) writeThreadSelectorOverride(host.dir, threadId, canonicalProvider, targetAccount);
  host.meta.setAccountOverride(threadId, {
    provider: canonicalProvider,
    account: targetAccount,
    switchedAt: now(),
    pendingBootstrap: bootstrapContext,
  });
  const updatedDb = host.db.update(threadId, {
    acpSessionId: null,
    status: opts?.status ?? "idle",
    loadErrorCode: null,
    loadErrorMessage: null,
    errorMessage: null,
  });
  const clearedRuntime = host.meta.runtime(threadId, {}, ["configOptions", "configCatalogComplete", "configCatalogNote"]);
  host.bus.emit({ type: "thread-runtime-updated", threadId, runtime: clearedRuntime });
  host.routeBinding.setManualSwitchRoute(
    threadId,
    canonicalProvider,
    targetAccount,
    config,
    official ? "official-cli" : "gateway",
  );
  const updatedThread = host.meta.thread(updatedDb);
  host.bus.emit({ type: "thread-updated", thread: updatedThread });
  return {
    thread: updatedThread,
    previousAccount,
    account: targetAccount,
    mode: "clean_session_bootstrap",
    bootstrapChars: bootstrapContext.length,
  };
}
