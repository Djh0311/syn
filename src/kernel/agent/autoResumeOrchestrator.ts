import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { z } from "zod";
import { resolveSessionAccount } from "../../adapters/legacy-magpie/liveFeed";
import { configHome } from "../../adapters/legacy-magpie/paths";
import { canonicalAgent, lockedAccount, readSelector } from "../../infra/gateway/selector";
import {
  resolveLennyAutoResume,
  type ErrorEnvelope,
  type RouteAttribution,
} from "../../shared/protocol";
import type { RpcData } from "../acpRpc";
import { now } from "../db";
import { isProjectArchived } from "../projectLifecycle";
import type { GatewayService } from "../gateway/gatewayService";
import { LennyAutoResume, isSupportedAutoResumeEntry, quotaFailure } from "../lennyAutoResume";
import { applyAutoSwitchForNativeThread, threadSelectorPath } from "./accountSwitch";
import { clearQueue, settleSessionTurnOnce } from "./sessionLifecycle";
import {
  buildLennyToolSummary,
  type EngineHost,
  type Item,
  type LaunchOptions,
  type Session,
  type Turn,
} from "./types";

function matchesQuotaSource(sourceId: string, provider: string): boolean {
  const s = sourceId.trim().toLowerCase();
  const p = provider.trim().toLowerCase();
  return s === p || canonicalAgent(s) === canonicalAgent(p);
}

function readThreadSelectorAccount(
  dir: string,
  threadId: string,
  canonicalProvider: "antigravity" | "codex",
): string | undefined {
  try {
    const filePath = threadSelectorPath(dir, threadId);
    if (!fs.existsSync(filePath)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      locked?: Record<string, unknown>;
      order?: Record<string, unknown>;
    };
    const lockedVal = parsed?.locked?.[canonicalProvider];
    if (typeof lockedVal === "string" && lockedVal.trim()) return lockedVal.trim();
    const orderList = parsed?.order?.[canonicalProvider];
    if (Array.isArray(orderList) && typeof orderList[0] === "string" && orderList[0].trim()) {
      return orderList[0].trim();
    }
  } catch (err) {
    console.warn("[AutoResume] 读取单对话选择器失败:", err);
  }
  return undefined;
}

function readGlobalLockedAccount(
  dir: string,
  entryId: string,
  canonicalProvider: "antigravity" | "codex",
): string | undefined {
  try {
    const sel = readSelector(dir);
    return lockedAccount(sel, canonicalProvider) ?? lockedAccount(sel, entryId);
  } catch (err) {
    console.warn("[AutoResume] 读取全局选号锁定配置失败:", err);
    return undefined;
  }
}

export function prepareAutoResumePendingRetry(opts: {
  host: EngineHost;
  id: string;
  entryId: string;
  s: Session;
  turn: Turn;
  status: Item<"assistant">["status"];
  route?: z.infer<typeof RouteAttribution>;
  event?: RpcData;
  failure: unknown;
  incomplete?: string;
  prebuiltEnvelope?: ErrorEnvelope;
  launchOpts: LaunchOptions;
}): { unknownQuotaAccountNotice: boolean } {
  const { host, id, entryId, s, turn, status, route, event, failure, incomplete, prebuiltEnvelope, launchOpts } = opts;
  if (launchOpts.createdBy === "harness_closeout_auto" || turn.createdBy === "harness_closeout_auto") {
    return { unknownQuotaAccountNotice: false };
  }
  if (status !== "error" || !isSupportedAutoResumeEntry(entryId)) {
    return { unknownQuotaAccountNotice: false };
  }
  const statusHint = event?.status && /^\d{3}$/.test(String(event.status)) ? Number(event.status) : undefined;
  const isQuotaExhausted = prebuiltEnvelope
    ? prebuiltEnvelope.category === "quota_exhausted"
    : quotaFailure({
        code: (failure as { code?: string | number })?.code,
        message: String(failure ?? incomplete ?? ""),
        status: statusHint,
      });
  const gatewayAttemptsCount = prebuiltEnvelope?.attempts?.length ?? 0;
  const gatewayAlreadyFailedOver = gatewayAttemptsCount > 1 || prebuiltEnvelope?.category === "all_candidates_failed";
  if (!isQuotaExhausted || gatewayAlreadyFailedOver) {
    return { unknownQuotaAccountNotice: false };
  }

  const hadToolSideEffect = Boolean(turn.hadToolSideEffect);
  const toolSummary = buildLennyToolSummary(turn.tools);
  const requestId = host.store.read(id).filter((i) => i.type === "user").at(-1)?.itemId;
  const retryCount = launchOpts.resume?.retryCount ?? 0;

  if (entryId === "lenny") {
    if (route?.account && route.source !== "lenny") {
      s.pendingRetry = {
        entryId,
        threadId: id,
        provider: route.source,
        account: route.account,
        retryCount,
        requestId,
        hadToolSideEffect,
        ...(toolSummary ? { toolSummary } : {}),
        gatewayAttemptsCount,
        failedCallId: prebuiltEnvelope?.callId,
        failedTurnId: prebuiltEnvelope?.turnId,
      };
      return { unknownQuotaAccountNotice: false };
    }
    return { unknownQuotaAccountNotice: true };
  }

  const canonicalProvider = canonicalAgent(entryId) as "antigravity" | "codex";
  const overrideAcct = host.meta.getAccountOverride(id);
  const fromOverride =
    overrideAcct && canonicalAgent(overrideAcct.provider) === canonicalProvider ? overrideAcct.account : undefined;
  const fromThreadSelector = readThreadSelectorAccount(host.dir, id, canonicalProvider);
  const fromRoute = route?.account && route.source !== "lenny" ? route.account : undefined;
  const sessionSid = s.sid ?? host.db.thread(id).acpSessionId;
  const routeCfgDir = host.getRoutePaths()?.config ?? process.env.MAGPIE_CONFIG_DIR ?? configHome;
  const routeStateDir = host.getRoutePaths()?.stateDir ?? path.join(host.dir, "account-gateway");
  const normalizedEntry = entryId === "antigravity" ? "agy" : entryId;
  const sessionResolved = sessionSid
    ? resolveSessionAccount(routeCfgDir, routeStateDir, normalizedEntry, sessionSid)
    : null;
  const fromSessionBinding =
    sessionResolved?.why === "会话绑定账号" && sessionResolved.account ? sessionResolved.account : undefined;
  const fromGlobalLock = readGlobalLockedAccount(host.dir, entryId, canonicalProvider);
  const attributed = fromOverride ?? fromThreadSelector ?? fromRoute ?? fromSessionBinding ?? fromGlobalLock;

  if (!attributed && !host.getAutoResume()) {
    return { unknownQuotaAccountNotice: true };
  }
  s.pendingRetry = {
    entryId,
    threadId: id,
    provider: canonicalProvider,
    ...(attributed ? { account: attributed } : {}),
    retryCount,
    requestId,
    hadToolSideEffect,
    ...(toolSummary ? { toolSummary } : {}),
    gatewayAttemptsCount,
    failedCallId: prebuiltEnvelope?.callId,
    failedTurnId: prebuiltEnvelope?.turnId,
  };
  return { unknownQuotaAccountNotice: false };
}

export function enableAutoResumeOnEngine(host: EngineHost, gateway: GatewayService) {
  host.setRoutePaths(gateway.routeMetadataPaths);
  host.setOwnGatewayUrl(gateway.ownGatewayUrl);
  const lastUser = (id: string) => host.store.read(id).filter((i) => i.type === "user").at(-1);
  host.setAutoResume(
    new LennyAutoResume(host.dir, {
      gatewayUrl: gateway.ownGatewayUrl,
      reportCooldown: gateway.backend.reportLennyCooldown
        ? async (req) => {
            await gateway.backend.reportLennyCooldown!(req);
          }
        : undefined,
      settings: () => resolveLennyAutoResume(host.meta.safeSettings().lennyAutoResume),
      routing: () => gateway.backend.getRouting(),
      accounts: async (source) =>
        (await gateway.backend.getQuotas()).sources.find((s) => matchesQuotaSource(s.id, source))?.accounts ?? [],
      refreshAccounts: async (source) => {
        try {
          const provider = canonicalAgent(source.trim().toLowerCase());
          if (gateway.backend.accountAdmin) {
            await gateway.backend.accountAdmin.accountAction("refresh", { provider });
          } else if (gateway.backend.collectPluginUsage) {
            await gateway.backend.collectPluginUsage([provider]);
          }
        } catch (err) {
          console.warn("[AutoResume] 到点刷新网关额度失败，降级读取最新快照:", err);
        }
        return (await gateway.backend.getQuotas()).sources.find((s) => matchesQuotaSource(s.id, source))?.accounts ?? [];
      },
      select: async (agent, email) => {
        const canon = canonicalAgent(agent.trim().toLowerCase());
        // Never mutate global preferred account for native ACP entries (codex / agy).
        if (canon === "codex" || canon === "antigravity") return;
        await gateway.accountAdmin.accountAction("preferred", { agent, email });
        host.bus.emit({ type: "gateway-updated", at: now() });
      },
      valid: (id, requestId) => {
        if (host.isDisposed() || host.sessions.get(id)?.task || host.sessions.get(id)?.closing) return false;
        try {
          const t = host.db.thread(id);
          if (isProjectArchived(host.db, t.projectId)) return false;
          const latest = lastUser(id);
          if (latest?.type === "user" && latest.createdBy === "harness_closeout_auto") return false;
          return isSupportedAutoResumeEntry(t.entryId) && !t.archived && latest?.itemId === requestId;
        } catch {
          return false;
        }
      },
      notify: (threadId, message) => {
        const entryId = (() => {
          try {
            return host.db.thread(threadId).entryId;
          } catch {
            return undefined;
          }
        })();
        const title = entryId === "lenny" ? "Lenny 自动续跑" : "自动换号续跑";
        host.item({ type: "system_error", itemId: randomUUID(), createdAt: now(), threadId, message });
        host.notify({ threadId, title, message });
        host.update(threadId, {});
      },
      stopped: (id, message, outcome) => {
        if (outcome !== "cancelled") clearQueue(host, id);
        const thread = host.update(id, {
          status: outcome === "cancelled" ? "idle" : "error",
          errorMessage: outcome === "error" ? message : null,
        });
        settleSessionTurnOnce(host, host.sessions.get(id)?.turnStateRef, thread, outcome);
      },
      resume: async (p, targetAccount) => {
        const currentThread = host.db.thread(p.threadId);
        if (currentThread.archived || isProjectArchived(host.db, currentThread.projectId)) return;
        const isNativeSwitch =
          currentThread.entryId === "codex" ||
          currentThread.entryId === "agy" ||
          currentThread.entryId === "antigravity";

        if (targetAccount) {
          if (isNativeSwitch) {
            const canonicalProvider = canonicalAgent(currentThread.entryId) as "antigravity" | "codex";
            await applyAutoSwitchForNativeThread(host, p.threadId, canonicalProvider, targetAccount, {
              previousAccount: p.exhaustedAccount,
              status: "running",
            });
          } else {
            const cfg = host.getRoutePaths()?.config ?? process.env.MAGPIE_CONFIG_DIR ?? configHome;
            host.meta.setAccountOverride(p.threadId, {
              provider: p.provider,
              account: targetAccount,
              switchedAt: now(),
            });
            host.routeBinding.setManualSwitchRoute(p.threadId, p.provider, targetAccount, cfg, "lenny-pool");
            const cached = host.sessions.get(p.threadId);
            if (cached) {
              cached.closing = true;
              host.sessions.delete(p.threadId);
              try {
                await cached.rpc.close();
              } catch (err) {
                console.warn("[LennyAutoResume] close cached session failed:", err);
                host.retryCleanup.set(p.threadId, cached.rpc);
              }
            }
          }
        }

        const thread = host.db.thread(p.threadId);
        const originUser =
          (p.requestId
            ? host.store.read(p.threadId).find((i) => i.type === "user" && i.itemId === p.requestId)
            : undefined) ?? lastUser(p.threadId);
        const preservedCreatedBy = originUser?.type === "user" ? originUser.createdBy : undefined;
        const preservedCreationSource = originUser?.type === "user" ? originUser.creationSource : undefined;
        if (preservedCreatedBy === "harness_closeout_auto") return;
        const toolSummary = p.toolSummary?.trim();
        host.item({
          type: "system_error",
          itemId: randomUUID(),
          createdAt: now(),
          threadId: p.threadId,
          message: "已换号续跑" + (toolSummary ? "。上一轮工具执行情况：\n" + toolSummary : ""),
        });
        host.update(p.threadId, { status: "running", errorMessage: null });
        const continuation = [
          "请继续完成刚才因额度用尽而中断的任务。",
          "已换号续跑。",
          toolSummary
            ? "上一轮中断前已经执行过以下工具操作，请利用这些结果继续，尤其不要重复执行已经完成的写入或副作用：\n" +
              toolSummary
            : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        void host.launch(thread, host.lookup(thread.entryId), continuation, false, {
          ...(preservedCreatedBy ? { createdBy: preservedCreatedBy } : {}),
          ...(preservedCreationSource ? { creationSource: preservedCreationSource } : {}),
          resume: {
            sinceSwitch: Date.parse(p.resumeAt),
            failoverFrom: p.exhaustedAccount,
            retryCount: p.retryCount,
            requestId: p.requestId,
            ...(p.failedCallId ? { failedCallId: p.failedCallId } : {}),
            ...(p.failedTurnId ? { failedTurnId: p.failedTurnId } : {}),
          },
        });
      },
    }),
  );
}
