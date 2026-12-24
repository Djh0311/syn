import { toast } from "sonner";
import type { KbSyncPublishResult } from "../../shared/protocol";

type KbSyncCarrier = { kbSync?: Partial<KbSyncPublishResult> } | undefined;

export function toastKbWriteOutcome(payload: KbSyncCarrier, success: string, options?: { description?: string }) {
  const sync = payload?.kbSync;
  if (sync?.status === "failed") {
    const detail = sync.detail?.trim() || "请检查网络或远端知识主本连通性";
    toast.error(`未写入远端知识主本（本机没有改动）：${detail}`, {
      description: "请到总览或知识库页查看状态，确认连通后重试。",
    });
    return "failed" as const;
  }
  if (sync?.status === "pending") {
    toast.warning("远端知识主本写入结果核对中，连上后将自动确认", {
      description: sync.detail?.trim() || "请勿重复提交，待恢复连通后将自动核对是否已落盘。",
    });
    return "pending" as const;
  }
  if (sync?.status === "skipped") {
    toast.success(success, options);
    return "skipped" as const;
  }
  if (sync?.status === "ok") {
    const mirrorLagging = /镜像同步中|镜像回拉|lag|delay|mirror/i.test(sync.detail ?? "");
    const primaryNote = mirrorLagging ? "已写入远端知识主本，本机镜像同步中" : "已写入远端知识主本";
    const headline = success
      ? success.includes("远端知识主本") || success.includes("主本")
        ? success
        : `${success}（${primaryNote}）`
      : primaryNote;
    toast.success(headline, options);
    return "ok" as const;
  }
  toast.success(success, options);
  return "ok" as const;
}
