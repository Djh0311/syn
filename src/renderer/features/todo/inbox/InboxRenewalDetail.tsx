import { useEffect, useState } from "react";
import { CheckCircle2 } from "lucide-react";
import { RenewalMethod, type KbSyncPublishResult, type RenewalItem } from "../../../../shared/protocol";
import type { UnifiedInboxItem } from "../../../store/unifiedInbox";
import * as wb from "../../../store/workbenchStore";
import { Btn, Card, SelectMenu, Tag } from "../../../ui";
import {
  readPayload,
  renewalCountdown,
  stripPendingConfirmPrefix,
  type RunDetail,
} from "./inboxHelpers";

const renewalCyclePresets = ["月付", "季付", "半年", "年付", "7天", "14天", "按量", "一次性", "长期"];
const CUSTOM_RENEWAL_CYCLE = "__custom__";

export function RenewalDetail({
  item,
  run,
  busy,
  openRenewals,
  onHandled,
}: {
  item: UnifiedInboxItem;
  run: RunDetail;
  busy?: string;
  openRenewals: () => void;
  onHandled?: (item: UnifiedInboxItem, message: string, opts?: { undoable?: boolean; auditId?: string }) => void;
}) {
  const payload = readPayload(item);
  const renewal = payload.kind === "renewal" ? payload.renewal : undefined;
  const [costRaw, setCostRaw] = useState(renewal?.costRaw ?? "");
  const [cycle, setCycle] = useState(renewal?.cycle ?? "");
  const [customCycle, setCustomCycle] = useState(!renewalCyclePresets.includes(renewal?.cycle ?? ""));
  const [method, setMethod] = useState(renewal?.method ?? "手动续费");
  const [nextDueDate, setNextDueDate] = useState(renewal?.nextDueDate ?? "");
  const [notes, setNotes] = useState(renewal?.notes ?? "");
  useEffect(() => {
    setCostRaw(renewal?.costRaw ?? "");
    setCycle(renewal?.cycle ?? "");
    setCustomCycle(!renewalCyclePresets.includes(renewal?.cycle ?? ""));
    setMethod(renewal?.method ?? "手动续费");
    setNextDueDate(renewal?.nextDueDate ?? "");
    setNotes(renewal?.notes ?? "");
  }, [renewal?.id, renewal?.costRaw, renewal?.cycle, renewal?.method, renewal?.nextDueDate, renewal?.notes]);
  if (!renewal) return null;
  const anomalies = renewal.anomalies ?? [];
  const hasFreeAnomaly = anomalies.some((a) => a.kind === "free_with_due_date" || a.kind === "free_with_positive_cost");
  const isFree = renewal.method === "永久免费";
  const dirty =
    costRaw !== renewal.costRaw ||
    cycle !== renewal.cycle ||
    method !== renewal.method ||
    nextDueDate !== renewal.nextDueDate ||
    notes !== renewal.notes;
  const canConfirmPending =
    costRaw.trim() !== "" &&
    costRaw.trim() !== "待补" &&
    cycle.trim() !== "" &&
    cycle.trim() !== "待确认";

  function buildPatch(forceStripPending = false) {
    if (!renewal) return {};
    const patch: Record<string, string> = {};
    if (costRaw !== renewal.costRaw) patch.costRaw = costRaw;
    if (cycle !== renewal.cycle) patch.cycle = cycle;
    if (method !== renewal.method) patch.method = method;
    if (nextDueDate !== renewal.nextDueDate) patch.nextDueDate = nextDueDate;
    let finalNotes = notes;
    if (forceStripPending || (renewal.pendingConfirm && canConfirmPending && notes === renewal.notes)) {
      finalNotes = stripPendingConfirmPrefix(notes);
    }
    if (finalNotes !== renewal.notes) patch.notes = finalNotes;
    return patch;
  }

  return (
    <Card className="space-y-3.5 p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {isFree ? (
          <strong className={anomalies.length ? "text-warn" : "text-ok"}>
            永久免费 · {anomalies.length ? "存在矛盾待核对" : "无需续费"}
          </strong>
        ) : (
          <strong className={renewal.alertLevel === "red" ? "text-destructive" : "text-warn"}>
            {renewal.alertLevel === "red" ? "红灯" : renewal.alertLevel === "yellow" ? "黄灯" : "待核对"} · {renewalCountdown(renewal)}
          </strong>
        )}
        <Tag>{renewal.category}</Tag>
        <Tag>{renewal.risk}</Tag>
        <Tag>{renewal.method}</Tag>
        {renewal.pendingConfirm && <Tag className="border-warn/40 bg-warn/10 text-warn">待确认 · 网关同步</Tag>}
      </div>
      <div className="grid gap-2.5 sm:grid-cols-3">
        <div className="rounded-lg hairline bg-secondary/40 px-3 py-2">
          <div className="text-[11px] text-muted-foreground">费用 / 方案</div>
          <div className="mt-0.5 text-xs font-medium text-foreground">
            {renewal.costRaw} · {renewal.method}
          </div>
        </div>
        <div className="rounded-lg hairline bg-secondary/40 px-3 py-2">
          <div className="text-[11px] text-muted-foreground">计费周期</div>
          <div className="mt-0.5 text-xs font-medium text-foreground">{renewal.cycle}</div>
        </div>
        <div className="rounded-lg hairline bg-secondary/40 px-3 py-2">
          <div className="text-[11px] text-muted-foreground">下次到期 / 重置日</div>
          <div className="num mt-0.5 text-xs font-medium text-foreground">{renewal.nextDueDate}</div>
        </div>
      </div>
      {(renewal.monthlyCostCny != null || renewal.monthlyCostUsd != null) && (
        <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
          {renewal.monthlyCostCny != null && (
            <span>折合月费：CNY {renewal.monthlyCostCny.toLocaleString("zh-CN", { maximumFractionDigits: 2 })}</span>
          )}
          {renewal.monthlyCostUsd != null && (
            <span>折合月费：USD {renewal.monthlyCostUsd.toLocaleString("zh-CN", { maximumFractionDigits: 2 })}</span>
          )}
        </div>
      )}
      {!!anomalies.length && (
        <div data-testid="renewal-anomalies-list" className="space-y-1 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
          {anomalies.map((anomaly, index) => (
            <p key={`${anomaly.kind}:${index}`} className={anomaly.severity === "critical" ? "font-medium text-destructive" : ""}>
              {anomaly.message}
            </p>
          ))}
        </div>
      )}
      {renewal.alertReason && <p className="rounded-md bg-warn/10 px-2.5 py-1.5 text-xs text-warn">{renewal.alertReason}</p>}
      {(renewal.purpose || renewal.notes) && (
        <p className="whitespace-pre-wrap text-xs text-muted-foreground">
          {[renewal.purpose, renewal.notes].filter(Boolean).join(" · ")}
        </p>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="grid gap-1 text-xs">
          费用（原币种）
          <input className="field" aria-label="费用" value={costRaw} onChange={(event) => setCostRaw(event.target.value)} placeholder="如：USD 20、CNY 120、免费" />
        </label>
        <div className="grid gap-1 text-xs">
          <span>续费方式</span>
          <SelectMenu
            ariaLabel="续费方式"
            value={method}
            options={RenewalMethod.options.map((v) => ({ value: v, label: v }))}
            onChange={(v) => setMethod(v as RenewalItem["method"])}
          />
        </div>
        <div className="grid gap-1 text-xs">
          <span>计费周期</span>
          <SelectMenu
            ariaLabel="计费周期"
            value={customCycle ? CUSTOM_RENEWAL_CYCLE : cycle}
            options={[...renewalCyclePresets.map((v) => ({ value: v, label: v })), { value: CUSTOM_RENEWAL_CYCLE, label: "自定义…" }]}
            onChange={(v) => {
              const isCustom = v === CUSTOM_RENEWAL_CYCLE;
              setCustomCycle(isCustom);
              if (!isCustom) setCycle(v);
            }}
          />
        </div>
        {customCycle && (
          <label className="grid gap-1 text-xs">
            自定义周期
            <input className="field" aria-label="自定义计费周期" value={cycle} onChange={(event) => setCycle(event.target.value)} placeholder="如：每 90 天" />
          </label>
        )}
        <label className="grid gap-1 text-xs sm:col-span-2">
          下次到期日 / 重置日
          <input className="field" aria-label="下次到期日" value={nextDueDate} onChange={(event) => setNextDueDate(event.target.value)} placeholder="YYYY-MM-DD、待补、长期或 -" />
        </label>
        <label className="grid gap-1 text-xs sm:col-span-2">
          备注
          <textarea className="field min-h-16" aria-label="续费备注" value={notes} onChange={(event) => setNotes(event.target.value)} />
        </label>
      </div>
      {(renewal.pendingConfirm || hasFreeAnomaly) && (
        <div className="flex flex-wrap items-center gap-2 border-t pt-2.5">
          {renewal.pendingConfirm && (
            <>
              <Btn
                size="xs"
                variant="solid"
                loading={busy === "confirm-pending"}
                disabled={!canConfirmPending}
                title={canConfirmPending ? "补齐费用和周期并移除待确认标记（保留网关锚点）" : "请先填写费用和计费周期后再确认入账"}
                onClick={() =>
                  void run(
                    "confirm-pending",
                    () => wb.updateRenewal(item.nodeId, renewal.id, buildPatch(true)),
                    { success: "已确认入账并更新台账", kbSyncToast: true },
                  )
                }
              >
                确认入账
              </Btn>
              <Btn
                size="xs"
                variant="outline"
                loading={busy === "mark-free"}
                onClick={() =>
                  void run(
                    "mark-free",
                    () =>
                      wb.updateRenewal(item.nodeId, renewal.id, {
                        method: "永久免费",
                        costRaw: "免费",
                        cycle: "长期",
                        nextDueDate: "长期",
                        notes: stripPendingConfirmPrefix(notes),
                      }),
                    { success: "已标为永久免费", kbSyncToast: true },
                  )
                }
              >
                标为永久免费
              </Btn>
            </>
          )}
          {hasFreeAnomaly && (
            <>
              <Btn
                size="xs"
                variant="warn"
                loading={busy === "clear-free-fields"}
                onClick={() =>
                  void run(
                    "clear-free-fields",
                    () => wb.updateRenewal(item.nodeId, renewal.id, { nextDueDate: "长期", costRaw: "免费" }),
                    { success: "已清空到期日与费用", kbSyncToast: true },
                  )
                }
              >
                清空到期日与费用
              </Btn>
              <Btn
                size="xs"
                variant="outline"
                loading={busy === "to-manual"}
                onClick={() =>
                  void run(
                    "to-manual",
                    () => wb.updateRenewal(item.nodeId, renewal.id, { method: "手动续费" }),
                    { success: "已改为手动续费", kbSyncToast: true },
                  )
                }
              >
                改为手动续费
              </Btn>
              <Btn
                size="xs"
                variant="outline"
                loading={busy === "to-auto"}
                onClick={() =>
                  void run(
                    "to-auto",
                    () => wb.updateRenewal(item.nodeId, renewal.id, { method: "自动扣款" }),
                    { success: "已改为自动扣款", kbSyncToast: true },
                  )
                }
              >
                改为自动扣款
              </Btn>
            </>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Btn
          variant="solid"
          data-testid="todo-mark-renewed-btn"
          loading={busy === "quick-renew"}
          disabled={!renewal.canQuickRenew || Boolean(item.offline)}
          title={renewal.canQuickRenew ? "已经付过钱了：把到期日顺延一个计费周期" : "这类条目需要手动编辑到期日"}
          onClick={() =>
            void run(
              "quick-renew",
              async () => {
                const res = (await wb.markRenewalRenewed(item.nodeId, renewal.id, {
                  expectedDueDate: renewal.nextDueDate,
                })) as { auditId?: string; kbSync?: KbSyncPublishResult } | undefined;
                if (res?.kbSync?.status !== "failed") {
                  onHandled?.(item, `已标记已续费：${renewal.name || item.title}`, {
                    undoable: true,
                    auditId: res?.auditId,
                  });
                }
                return res;
              },
              { reload: false, kbSyncToast: true },
            )
          }
        >
          <CheckCircle2 size={13} aria-hidden="true" />
          标记已续费
        </Btn>
        <Btn
          variant="outline"
          loading={busy === "save-renewal"}
          disabled={!dirty || Boolean(item.offline)}
          onClick={() =>
            void run(
              "save-renewal",
              () => wb.updateRenewal(item.nodeId, renewal.id, buildPatch(false)),
              { success: "已保存续费条目", kbSyncToast: true },
            )
          }
        >
          保存到期日与备注
        </Btn>
        <Btn size="xs" className="ml-auto" onClick={openRenewals}>
          查看续费台账 ↗
        </Btn>
      </div>
    </Card>
  );
}
