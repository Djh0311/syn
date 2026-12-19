import { useEffect, useState } from "react";
import { toast } from "sonner";
import { redactDiagnosticText } from "../../../shared/redaction";
import { openPreparedDraft } from "../../store/workbenchStore";
import { AlertBanner, Btn } from "../../ui";
import { safeGovernanceClient, type ServiceLogKind } from "./opsShared";

// A status response may also include recent journal lines or the launchd environment.
// Project only known service state fields. Raw transient logs stay in the viewer.
function stateLine(source: ServiceLogKind, output: string): string {
  if (source === "docker") return /^(?:created|running|paused|restarting|removing|exited|dead)$/i.test(output.trim()) ? output.trim() : "";
  if (source === "launchd") return output.match(/^\s*"?LastExitStatus"?\s*=\s*(-?\d+)/m)?.[0]?.trim() ?? "";
  return output.match(/^\s*Active:\s*[\w-]+(?:\s+\([\w -]+\))?/m)?.[0]?.trim() ?? "";
}

export function ServiceDiagnosis({ nodeId, host, source, target, dismiss, close }: {
  nodeId: string;
  host: string;
  source: ServiceLogKind;
  target: string;
  dismiss: () => void;
  close: () => void;
}) {
  const [prompt, setPrompt] = useState<string>();
  const [issue, setIssue] = useState("");
  const [statusSummary, setStatusSummary] = useState("");
  useEffect(() => {
    let current = true;
    async function prepare() {
      let receipt: string;
      try {
        const api = safeGovernanceClient(nodeId);
        if (!api?.opsServiceAction) throw new Error();
        const res = await api.opsServiceAction({ host, source, target, action: "status" });
        if (current) setStatusSummary(res.summary || "");
        const state = stateLine(source, res.stdout ?? "");
        receipt = [
          res.ok ? "状态查询成功" : "状态查询失败",
          res.exitCode != null ? `退出码 ${res.exitCode}` : "",
          state || "未取得明确的运行状态",
        ].filter(Boolean).join("，");
      } catch {
        receipt = "无法查询状态，请先检查主机连接和服务名。";
      }
      if (current) setPrompt(redactDiagnosticText([
        `请排查主机 ${host} 上的 ${source} 服务 ${target}。`,
        receipt,
        "请根据现有信息给出可能原因和只读排查步骤，列出还需确认的信息。请勿重启或更改配置。",
      ].join("\n")));
    }
    void prepare();
    return () => { current = false; };
  }, [nodeId, host, source, target]);

  function open() {
    const result = openPreparedDraft(nodeId, prompt ?? "");
    if (result === "opened") close();
    else setIssue(result === "occupied"
      ? "已有未发送的草稿。请先处理原草稿，或复制本段自行添加。"
      : "当前节点没有可用项目，请检查连接或复制草稿。");
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(prompt ?? "");
      toast.success("排查草稿已复制");
    } catch {
      setIssue("无法访问剪贴板，请选中文字复制。");
    }
  }

  return (
    <div className="space-y-2 rounded-lg border bg-secondary/40 p-2 text-[11px]">
      {prompt == null ? <p role="status">正在读取服务状态…</p> : (
        <>
          {statusSummary && <p className="break-all text-muted-foreground">{statusSummary}</p>}
          <label className="block text-muted-foreground">
            排查草稿 · 可编辑，未附带日志，需自行确认发送
            <textarea className="mt-1 block w-full resize-y rounded-md border bg-background p-2 text-xs text-foreground"
              rows={5} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          </label>
          {issue && <AlertBanner compact variant="warning" onDismiss={() => setIssue("")}>{issue}</AlertBanner>}
        </>
      )}
      <div className="flex flex-wrap gap-1.5">
        <Btn size="xs" variant="solid" disabled={!prompt?.trim()} onClick={open}>带入新对话</Btn>
        <Btn size="xs" variant="outline" disabled={!prompt?.trim()} onClick={() => void copy()}>复制草稿</Btn>
        <Btn size="xs" variant="ghost" onClick={dismiss}>关闭草稿</Btn>
      </div>
    </div>
  );
}
