import { identityForModel } from "./officialAccounts";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import type { z } from "zod";
import { liveFeed, publicField, routingAlias } from "../../adapters/legacy-magpie/liveFeed";
import { configHome } from "../../adapters/legacy-magpie/paths";
import { readFileTail } from "../../infra/fileProjectionCache";
import { isRow, type Row } from "../../infra/gateway/storage";
import { sanitizeTraceId } from "../../shared/contracts/trace";
import {
  RouteAttribution,
  RoutedAccount,
  assistantHasContent,
  sanitizeErrorText,
  sanitizePublicErrorEnvelope,
  type ErrorEnvelope,
  type ThreadRecord,
} from "../../shared/protocol";
import { isOfficialCursorEntry, isOfficialDevinEntry, isOfficialFactoryEntry, type Entry } from "../acpEntries";
import type { RpcData } from "../acpRpc";
import { canonicalNativeVaultProvider } from "./nativeAcpAuth";
import { isStickyAgyEntry, safePublicText, type EngineHost, type InternalResult, type Item, type LaunchOptions, type Session, type Turn } from "./types";

export interface LennyTurnGatewayReceipt {
  turnId: string;
  callId?: string;
  synCallId?: string;
  requestId?: string;
  upstreamReceiptId?: string;
  status: number;
  complete: boolean;
  provider?: string;
  account?: string;
  why?: string;
  failoverFrom?: string;
  resolvedModel?: string;
  cascadedFrom?: string;
  cascadeReason?: string;
  error?: string;
  errorCode?: string;
  errorEnvelope?: ErrorEnvelope;
}

export interface GatewayTurnReceipt extends LennyTurnGatewayReceipt {
  decision?: z.infer<typeof RoutedAccount>;
}

function decodeGatewayHeaderValue(raw: string | string[] | undefined): string | undefined {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (typeof first !== "string" || !first.trim()) return undefined;
  try {
    return decodeURIComponent(first.trim());
  } catch {
    return first.trim();
  }
}

function receiptId(raw: unknown): string | undefined {
  const id = sanitizeTraceId(raw);
  return id && publicField(id) === id ? id : undefined;
}

export function buildLennyTurnGatewayReceipt(
  turnId: string,
  effectiveCallId: string | undefined,
  status: number,
  headers: http.IncomingHttpHeaders,
): LennyTurnGatewayReceipt {
  const rawAcct = decodeGatewayHeaderValue(headers["x-syn-account"]);
  const resolvedModel = publicField(decodeGatewayHeaderValue(headers["x-syn-model"])) ?? undefined;
  const cascadedFrom = publicField(decodeGatewayHeaderValue(headers["x-syn-cascade-from"])) ?? undefined;
  const cascadeReason = publicField(decodeGatewayHeaderValue(headers["x-syn-cascade-reason"])) ?? undefined;
  const callId = receiptId(decodeGatewayHeaderValue(headers["x-syn-call-id"])) ?? receiptId(effectiveCallId);
  return {
    turnId,
    callId, synCallId: callId,
    requestId: receiptId(decodeGatewayHeaderValue(headers["x-syn-request-id"])),
    upstreamReceiptId: ["x-syn-upstream-receipt-id", "x-request-id", "request-id", "openai-request-id", "anthropic-request-id"]
      .map(name => receiptId(decodeGatewayHeaderValue(headers[name]))).find(Boolean),
    status,
    complete: status >= 200 && status < 300,
    provider: publicField(decodeGatewayHeaderValue(headers["x-syn-source"])) ?? undefined,
    account: rawAcct && rawAcct !== "unknown" ? (publicField(rawAcct) ?? undefined) : undefined,
    why: publicField(decodeGatewayHeaderValue(headers["x-syn-account-why"])) ?? undefined,
    failoverFrom: publicField(decodeGatewayHeaderValue(headers["x-syn-failover-from"])) ?? undefined,
    ...(resolvedModel ? { resolvedModel } : {}),
    ...(cascadedFrom ? { cascadedFrom } : {}),
    ...(cascadeReason ? { cascadeReason } : {}),
  };
}

export interface GatewayTurnReceiptSummary {
  turnId: string;
  receipts: GatewayTurnReceipt[];
  totalCalls: number;
  succeededCalls: number;
  failedCalls: number;
  allFailed: boolean;
  lastReceipt?: GatewayTurnReceipt;
  bestAttributed?: GatewayTurnReceipt;
}

const RECEIPT_TAIL_MAX_BYTES = 512 * 1024;

function parseReceiptRow(row: Row, turnId: string): GatewayTurnReceipt {
  const rawStatus = row.status;
  const status =
    typeof rawStatus === "number" && Number.isFinite(rawStatus)
      ? rawStatus
      : typeof rawStatus === "string" && /^\d{3}$/.test(rawStatus.trim())
        ? Number(rawStatus.trim())
        : row.complete === true
          ? 200
          : 500;
  const complete = row.complete === true ? true : row.complete === false ? false : status >= 200 && status < 300;
  const attempted = Array.isArray(row.attempted) ? row.attempted.filter(isRow) : [];
  const lastAttempt = attempted.at(-1);
  const parsedDecision = isRow(row.decision) ? RoutedAccount.safeParse(row.decision) : undefined;
  const decision = parsedDecision?.success ? parsedDecision.data : undefined;
  const rawAcct =
    (typeof row.account === "string" && row.account.trim() && row.account !== "unknown" ? row.account : undefined) ??
    (decision?.accountKey && decision.accountKey !== "unknown" ? decision.accountKey : undefined) ??
    (typeof lastAttempt?.accountKey === "string" && lastAttempt.accountKey !== "unknown" ? lastAttempt.accountKey : undefined);
  const rawProv =
    (typeof row.provider === "string" && row.provider.trim() ? row.provider : undefined) ??
    decision?.source ??
    (typeof lastAttempt?.source === "string" && lastAttempt.source !== "gateway" ? lastAttempt.source : undefined);
  const errorEnvelope = isRow(row.errorEnvelope)
    ? sanitizePublicErrorEnvelope(row.errorEnvelope as ErrorEnvelope, { turnId })
    : undefined;
  const rawErr =
    (typeof row.error === "string" && row.error.trim() ? row.error : undefined) ??
    errorEnvelope?.redactedText;
  const rawCode = row.errorCode ?? errorEnvelope?.code;
  const resolvedModel =
    publicField(
      typeof row.resolvedModel === "string" && row.resolvedModel.trim()
        ? row.resolvedModel
        : typeof row.upstreamModel === "string" && row.upstreamModel.trim()
          ? row.upstreamModel
          : undefined,
    ) ?? undefined;
  const cascadedFrom = publicField(row.cascadedFrom) ?? undefined;
  const cascadeReason = publicField(row.cascadeReason) ?? undefined;
  return {
    turnId,
    callId: receiptId(row.callId),
    synCallId: receiptId(row.synCallId ?? row.callId),
    requestId: receiptId(row.requestId),
    upstreamReceiptId: receiptId(row.upstreamReceiptId),
    status,
    complete,
    provider: publicField(rawProv) ?? undefined,
    account: publicField(rawAcct) ?? undefined,
    why: publicField(row.why) ?? undefined,
    failoverFrom: publicField(row.failoverFrom) ?? undefined,
    ...(resolvedModel ? { resolvedModel } : {}),
    ...(cascadedFrom ? { cascadedFrom } : {}),
    ...(cascadeReason ? { cascadeReason } : {}),
    error: rawErr ? sanitizeErrorText(rawErr) : undefined,
    errorCode: typeof rawCode === "string" || typeof rawCode === "number" ? String(rawCode) : undefined,
    ...(errorEnvelope ? { errorEnvelope } : {}),
    ...(decision ? { decision } : {}),
  };
}

/**
 * Reads persisted gateway call receipts correlated by `turnId` from `usage.jsonl`
 * and recent `routing/YYYY-MM-DD.jsonl` files.
 */
export function readGatewayTurnReceipts(stateDir: string, turnId: string, nowMs = Date.now()): GatewayTurnReceipt[] {
  if (!turnId || !stateDir) return [];
  const days = [nowMs, nowMs - 86_400_000].map((t) => new Date(t).toISOString().slice(0, 10) + ".jsonl");
  const candidateFiles = [
    path.join(stateDir, "usage.jsonl"),
    ...days.map((d) => path.join(stateDir, "routing", d)),
  ];
  const seen = new Set<string>();
  const out: GatewayTurnReceipt[] = [];
  for (const file of candidateFiles) {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    const raw = readFileTail(file, RECEIPT_TAIL_MAX_BYTES, {
      skipFirstPartialLine: st.size > RECEIPT_TAIL_MAX_BYTES,
      rejectSymlink: true,
    });
    if (!raw) continue;
    for (const line of raw.split("\n")) {
      if (!line.includes(turnId)) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { continue; }
      if (!isRow(parsed) || parsed.turnId !== turnId) continue;
      const key = `${parsed.requestId ?? parsed.synCallId ?? parsed.callId ?? ""}|${parsed.t ?? ""}|${parsed.status ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(parseReceiptRow(parsed, turnId));
    }
  }
  return out;
}

export function summarizeTurnGatewayReceipts(turnId: string, receipts: readonly GatewayTurnReceipt[]): GatewayTurnReceiptSummary {
  const succeededCalls = receipts.filter((r) => r.complete && r.status >= 200 && r.status < 300).length;
  const failedCalls = receipts.filter((r) => !r.complete || r.status >= 400).length;
  const totalCalls = receipts.length;
  const lastReceipt = receipts.at(-1);
  const bestAttributed =
    [...receipts].reverse().find((r) => Boolean(r.account && r.account !== "unknown")) ??
    [...receipts].reverse().find((r) => Boolean(r.provider)) ??
    lastReceipt;
  return {
    turnId,
    receipts: [...receipts],
    totalCalls,
    succeededCalls,
    failedCalls,
    allFailed: totalCalls > 0 && succeededCalls === 0 && failedCalls === totalCalls,
    lastReceipt,
    bestAttributed,
  };
}

function collectTurnGatewayReceipts(host: EngineHost, s: Session, turnId?: string): GatewayTurnReceipt[] {
  if (!turnId) return [];
  const stateDir = host.getRoutePaths()?.stateDir ?? path.join(host.dir, "account-gateway");
  const disk = readGatewayTurnReceipts(stateDir, turnId);
  const rpcWithReceipts = s.rpc as { getTurnGatewayReceipts?: (tid: string) => LennyTurnGatewayReceipt[] };
  const inBand = typeof rpcWithReceipts.getTurnGatewayReceipts === "function" ? rpcWithReceipts.getTurnGatewayReceipts(turnId) : [];
  if (!inBand.length) return disk;
  if (!disk.length) return inBand;
  const byCallId = new Map<string, GatewayTurnReceipt>();
  const merged: GatewayTurnReceipt[] = [];
  const keyOf = (r: GatewayTurnReceipt) => r.requestId ?? r.synCallId ?? r.callId;
  for (const r of inBand) {
    const key = keyOf(r);
    if (key) byCallId.set(key, { ...r });
    else merged.push(r);
  }
  for (const d of disk) {
    const key = keyOf(d);
    if (key && byCallId.has(key)) {
      const prev = byCallId.get(key)!;
      byCallId.set(key, {
        ...prev,
        ...d,
        callId: d.callId ?? prev.callId,
        synCallId: d.synCallId ?? prev.synCallId,
        requestId: d.requestId ?? prev.requestId,
        upstreamReceiptId: d.upstreamReceiptId ?? prev.upstreamReceiptId,
        provider: d.provider ?? prev.provider,
        account: d.account ?? prev.account,
        why: d.why ?? prev.why,
        failoverFrom: d.failoverFrom ?? prev.failoverFrom,
        error: d.error ?? prev.error,
        errorCode: d.errorCode ?? prev.errorCode,
        errorEnvelope: d.errorEnvelope ?? prev.errorEnvelope,
        decision: d.decision ?? prev.decision,
      });
    } else if (key) {
      byCallId.set(key, d);
    } else {
      merged.push(d);
    }
  }
  return [...byCallId.values(), ...merged];
}

/**
 * Verifies a completed Lenny/Pi turn against gateway `turnId` receipts.
 * If every gateway call in the turn failed with 4xx/5xx and the turn produced
 * zero assistant/thought/tool output, overrides pi-acp's spurious `end_turn`
 * so the turn is recorded as `error` instead of false `ok`.
 */
export function reconcileTurnOutcomeWithGateway(
  host: EngineHost,
  entry: Entry,
  s: Session,
  state: { loading: boolean; status: Item<"assistant">["status"]; persistedNew: boolean; failure: unknown; incomplete: string | undefined },
) {
  if (
    entry.id !== "lenny" ||
    state.status !== "completed" ||
    s.closing ||
    s.steering ||
    !s.turn ||
    s.turn.internal ||
    (s.turn as { agentCommand?: boolean }).agentCommand
  ) {
    return state;
  }
  const hasOutput =
    assistantHasContent(s.turn.assistant) ||
    Boolean(s.turn.hasActivity) ||
    Boolean(s.turn.thought.text.trim()) ||
    s.turn.tools.size > 0;
  if (hasOutput) return state;
  const receipts = collectTurnGatewayReceipts(host, s, s.turn.turnId);
  const summary = summarizeTurnGatewayReceipts(s.turn.turnId, receipts);
  const failed = [...receipts].reverse().find((r) => !r.complete || r.status >= 400);
  if (failed) {
    const reason =
      failed.error ||
      failed.errorEnvelope?.redactedText ||
      `本轮网关调用全部失败（HTTP ${failed.status}）`;
    const failure = Object.assign(Error(reason), {
      code: failed.errorCode ?? failed.errorEnvelope?.code ?? "gateway_upstream_error",
      statusHint: failed.status,
      source: failed.errorEnvelope?.source ?? "upstream",
      hasUpstreamResponse:
        (failed.errorEnvelope?.source ?? "upstream") === "upstream" || (failed.status >= 400 && failed.status !== 502),
      ...(failed.errorEnvelope ? { errorEnvelope: failed.errorEnvelope } : {}),
    });
    return { ...state, status: "error" as const, failure, incomplete: reason };
  }
  const last = summary.lastReceipt;
  const reason = last ? `网关返回空响应（HTTP ${last.status}，0 输出）` : "本轮未收到模型有效输出";
  const failure = Object.assign(Error(reason), {
    code: last ? "empty_upstream_response" : "empty_turn_output",
    ...(last ? { statusHint: last.status, hasUpstreamResponse: true } : { hasUpstreamResponse: false }),
    source: "upstream" as const,
  });
  return { ...state, status: "error" as const, failure, incomplete: reason };
}

export function claudeRouteAttribution(claudeAccountLabel?: string): z.infer<typeof RouteAttribution> {
  return {
    source: "claude-cli",
    account: claudeAccountLabel ?? "Claude Team",
    alias: "官方直连",
    why: "用你自己的 Claude 官方登录，不经过账号网关",
    accessMode: "official-cli",
  };
}

export function devinRouteAttribution(
  s?: Session,
  entry?: Entry,
  accountLabel?: string,
): z.infer<typeof RouteAttribution> {
  const cliVersion = publicField(s?.cliVersion ?? entry?.version);
  const cleanAccount = publicField(accountLabel);
  const hasRealAccount = Boolean(cleanAccount && !/^(?:devin cli|devin)$/i.test(cleanAccount));
  return {
    source: "devin",
    account: hasRealAccount ? cleanAccount! : "Devin CLI",
    alias: hasRealAccount ? null : "Devin（官方 CLI）",
    why: cliVersion ? `Devin 官方 CLI 直连（v${cliVersion}），不经过账号网关` : "Devin 官方 CLI 直连，不经过账号网关",
    ...(cliVersion ? { cliVersion } : {}),
    accessMode: "official-cli",
  };
}

export function officialNativeRouteAttribution(
  entryId: string,
  entryLabel: string | undefined,
  account: string | undefined | null,
  cliVersion?: string | null,
): z.infer<typeof RouteAttribution> {
  const cleanVer = publicField(cliVersion);
  const label = entryLabel || entryId;
  return {
    source: publicField(entryId) ?? "unknown",
    account: publicField(account) ?? null,
    alias: safePublicText(label).slice(0, 120),
    why: cleanVer ? `${label} 原生 ACP 直连（v${cleanVer}）` : `${label} 原生 ACP 直连`,
    ...(cleanVer ? { cliVersion: cleanVer } : {}),
    accessMode: "official-cli",
  };
}

export function resolveThreadDisplayRouteAttribution(
  host: EngineHost,
  thread: ThreadRecord,
  current: z.infer<typeof RouteAttribution> | undefined,
): z.infer<typeof RouteAttribution> | undefined {
  if (current?.account) return current;
  const prov = canonicalNativeVaultProvider(thread.entryId);
  if (!prov) return current;
  const live = host.sessions.get(thread.threadId);
  const override = host.meta.getAccountOverride(thread.threadId);
  const acct =
    (override?.provider === prov || !override?.provider ? override?.account : undefined) ??
    live?.resolvedAccount ??
    (live?.rpc as { resolvedAccountId?: string } | undefined)?.resolvedAccountId;
  let entry: Entry | undefined;
  try {
    entry = host.lookup(thread.entryId);
  } catch (err) {
    void err;
    entry = undefined;
  }
  if (prov === "devin") {
    return devinRouteAttribution(live, entry, acct);
  }
  return acct ? officialNativeRouteAttribution(thread.entryId, entry?.label, acct, live?.cliVersion ?? entry?.version) : current;
}

export function resolveTurnRouteAttribution(
  host: EngineHost,
  id: string,
  thread: ThreadRecord,
  entry: Entry,
  s: Session,
  turn: Turn,
  model: string | null,
  opts: LaunchOptions,
  internal?: InternalResult,
): { route?: z.infer<typeof RouteAttribution>; event?: RpcData; receiptCallIds?: string[]; receiptRequestIds?: string[] } {
  const gatewayEntry = ["agy", "codex", "lenny"].includes(entry.id);
  const config = host.getRoutePaths()?.config ?? process.env.MAGPIE_CONFIG_DIR ?? configHome;
  const immutableAgy = isStickyAgyEntry(entry.id) && !internal ? host.routeBinding.resolveImmutableAccount(id, s.sid ?? thread.acpSessionId, config) : null;
  const turnReceipts = entry.id === "lenny" ? collectTurnGatewayReceipts(host, s, turn.turnId) : [];
  const turnSummary = turnReceipts.length ? summarizeTurnGatewayReceipts(turn.turnId, turnReceipts) : undefined;
  const receiptEvent: RpcData | undefined = turnSummary?.bestAttributed
    ? {
        at: new Date().toISOString(),
        entryId: entry.id,
        provider: turnSummary.bestAttributed.provider ?? null,
        account: turnSummary.bestAttributed.account ?? null,
        model,
        status: String(turnSummary.lastReceipt?.status ?? turnSummary.bestAttributed.status),
        why: turnSummary.bestAttributed.why ?? (turnSummary.allFailed ? "网关调用失败回执" : "分流流水记录"),
        ...(turnSummary.bestAttributed.failoverFrom ? { failoverFrom: turnSummary.bestAttributed.failoverFrom } : {}),
        ...(turnSummary.bestAttributed.resolvedModel ? { resolvedModel: turnSummary.bestAttributed.resolvedModel } : {}),
        ...(turnSummary.bestAttributed.cascadedFrom ? { cascadedFrom: turnSummary.bestAttributed.cascadedFrom } : {}),
        ...(turnSummary.bestAttributed.cascadeReason ? { cascadeReason: turnSummary.bestAttributed.cascadeReason } : {}),
        ...(turnSummary.bestAttributed.decision ? { decision: turnSummary.bestAttributed.decision } : {}),
      }
    : undefined;
  const liveEvents = gatewayEntry && !receiptEvent
    ? liveFeed(config, host.getRoutePaths()?.stateDir ?? path.join(host.dir, "account-gateway"), Date.now(), {
        entryId: entry.id, threadId: id, sessionId: s.sid, start: turn.start, turnId: turn.turnId,
        concurrent: turn.concurrentRouting, changedAccount: opts.resume?.failoverFrom, sinceSwitch: opts.resume?.sinceSwitch, model,
      }).events
    : [];
  const event =
    receiptEvent ??
    liveEvents[0];
  const ids = (raw: unknown[]) => [...new Set(raw.flatMap(value => receiptId(value) ?? []))];
  const receiptCallIds = ids([
    ...turnReceipts.flatMap(r => [r.synCallId, r.callId]),
    ...liveEvents.flatMap(r => [r.synCallId, r.callId, ...(r.callIds ?? [])]),
  ]);
  const receiptRequestIds = ids([
    ...turnReceipts.map(r => r.requestId), ...liveEvents.flatMap(r => [r.requestId, ...(r.requestIds ?? [])]),
  ]);
  const override = gatewayEntry && !opts.resume ? host.meta.getAccountOverride(id) : undefined;
  const source = event?.provider ?? (override && !event?.account ? override.provider : entry.id);
  const eventAccount = event?.account ?? null;
  const account = immutableAgy ? immutableAgy.account : (eventAccount ?? override?.account ?? null);
  const matchedLiveEvent = !immutableAgy || !eventAccount || eventAccount === immutableAgy.account ? event : undefined;
  const cliVersion = publicField(s.cliVersion);
  if (entry.id === "opencode" || entry.id === "omp") {
    const identity = identityForModel(turn.officialAccounts, model);
    return { route: {
      source: entry.id, account: identity?.account ?? null, alias: identity?.alias ?? entry.label,
      why: identity ? "回合开始时的官方 CLI 账号" : "官方 CLI 未能唯一确认账号",
      accessMode: "official-cli", ...(cliVersion ? { cliVersion } : {}),
    } };
  }
  const route: z.infer<typeof RouteAttribution> | undefined =
    entry.transport === "claude-cli"
      ? { ...claudeRouteAttribution(host.getClaudeAccountLabel()), ...(cliVersion ? { cliVersion } : {}), accessMode: "official-cli" }
      : isOfficialDevinEntry(entry)
        ? devinRouteAttribution(
            s,
            entry,
            (() => {
              const ov = host.meta.getAccountOverride(id);
              return (ov && (!ov.provider || canonicalNativeVaultProvider(ov.provider) === "devin") ? ov.account : undefined) ??
                s.resolvedAccount ??
                (s.rpc as { resolvedAccountId?: string })?.resolvedAccountId;
            })(),
          )
        : isOfficialFactoryEntry(entry) || isOfficialCursorEntry(entry)
          ? officialNativeRouteAttribution(
              entry.id,
              entry.label,
              (() => {
                const prov = canonicalNativeVaultProvider(entry.id) ?? (isOfficialFactoryEntry(entry) ? "factory" : "cursor");
                const ov = host.meta.getAccountOverride(id);
                return (ov && (!ov.provider || canonicalNativeVaultProvider(ov.provider) === prov) ? ov.account : undefined) ??
                  s.resolvedAccount ??
                  (s.rpc as { resolvedAccountId?: string })?.resolvedAccountId;
              })(),
              cliVersion,
            )
          : gatewayEntry
          ? {
              source, account,
              alias: immutableAgy?.alias ?? routingAlias(config, source, account),
              why: immutableAgy
                ? (matchedLiveEvent?.why ?? (immutableAgy.healed ? "会话绑定账号（已自愈校准）" : "会话绑定账号"))
                : eventAccount ? (event?.why ?? "分流流水记录") : override ? "手动换号" : "未能确认实际账号",
              failoverFrom: opts.resume?.failoverFrom ?? matchedLiveEvent?.failoverFrom ?? undefined,
              ...(typeof (matchedLiveEvent as RpcData | undefined)?.resolvedModel === "string"
                ? { resolvedModel: String((matchedLiveEvent as RpcData).resolvedModel) }
                : {}),
              ...(typeof (matchedLiveEvent as RpcData | undefined)?.cascadedFrom === "string"
                ? { cascadedFrom: String((matchedLiveEvent as RpcData).cascadedFrom) }
                : {}),
              ...(typeof (matchedLiveEvent as RpcData | undefined)?.cascadeReason === "string"
                ? { cascadeReason: String((matchedLiveEvent as RpcData).cascadeReason) }
                : {}),
              ...(cliVersion ? { cliVersion } : {}),
              ...(entry.id === "lenny" ? (matchedLiveEvent ? { accessMode: "lenny-pool" as const } : {}) : { accessMode: "gateway" as const }),
              ...(matchedLiveEvent?.decision ? { decision: matchedLiveEvent.decision } : {}),
            }
          : cliVersion
            ? {
                source: publicField(entry.id) ?? "unknown", account: null,
                alias: safePublicText(entry.label || entry.id).slice(0, 120),
                why: "原生 ACP 直连", cliVersion, accessMode: "official-cli",
              }
            : undefined;
  return { route, event, receiptCallIds, receiptRequestIds };
}
