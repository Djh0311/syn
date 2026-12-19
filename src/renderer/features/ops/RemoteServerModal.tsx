import { useState } from "react";
import { toast } from "sonner";
import { isValidRemoteMachineHost, type OpsRemoteMachine } from "../../../shared/protocol";
import { errorLabel, governanceClient } from "../../store/workbenchStore";
import { AlertBanner, Btn, Modal } from "../../ui";

export function RemoteServerModal({
  nodeId,
  initial,
  onClose,
  onSaved,
}: {
  nodeId: string;
  initial?: OpsRemoteMachine;
  onClose: () => void;
  onSaved: () => void;
}) {
  const isEdit = Boolean(initial?.id);
  const [name, setName] = useState(initial?.name ?? "");
  const [host, setHost] = useState(initial?.host ?? initial?.id ?? "");
  const [note, setNote] = useState(initial?.note ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function submit() {
    const cleanName = name.trim();
    const cleanHost = host.trim();
    const cleanNote = note.trim();
    if (!cleanName) {
      setErr("请填写服务器显示名");
      return;
    }
    if (!cleanHost) {
      setErr("请填写 SSH 别名或 IP");
      return;
    }
    if (!isValidRemoteMachineHost(cleanHost)) {
      setErr("请输入合法的 SSH 别名、主机名或 IP（禁止包含空格、特殊符号或明文密码）");
      return;
    }
    setBusy(true);
    setErr("");
    try {
      const res = await governanceClient(nodeId).opsRemoteMachineUpsert({
        ...(initial?.id ? { id: initial.id } : {}),
        name: cleanName,
        host: cleanHost,
        note: cleanNote ? cleanNote : isEdit ? null : undefined,
      });
      toast.success(res.created ? `已添加服务器「${res.machine.name ?? res.machine.id}」` : `已更新服务器「${res.machine.name ?? res.machine.id}」`);
      onSaved();
      onClose();
    } catch (error) {
      setErr(errorLabel(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={isEdit ? "编辑服务器" : "添加服务器"}
      onClose={onClose}
      footer={
        <>
          <Btn onClick={onClose} disabled={busy}>
            取消
          </Btn>
          <Btn
            variant="solid"
            loading={busy}
            disabled={!name.trim() || !host.trim()}
            onClick={() => void submit()}
          >
            {isEdit ? "保存" : "添加服务器"}
          </Btn>
        </>
      }
    >
      <form
        className="space-y-3 text-xs"
        data-testid="remote-server-modal-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className="block space-y-1">
          <span className="font-medium text-foreground">
            显示名 <span className="text-destructive">*</span>
          </span>
          <input
            aria-label="显示名"
            autoFocus
            className="field"
            placeholder="例如：生产网关、香港节点"
            maxLength={80}
            value={name}
            disabled={busy}
            onChange={(e) => {
              setName(e.target.value);
              if (err) setErr("");
            }}
          />
        </label>

        <label className="block space-y-1">
          <span className="font-medium text-foreground">
            SSH 别名或 IP <span className="text-destructive">*</span>
          </span>
          <input
            aria-label="SSH 别名或 IP"
            className="field font-mono"
            placeholder="例如：prod-web、root@203.0.113.10 或 100.64.0.10"
            maxLength={128}
            value={host}
            disabled={busy}
            onChange={(e) => {
              setHost(e.target.value);
              if (err) setErr("");
            }}
          />
        </label>

        <label className="block space-y-1">
          <span className="font-medium text-foreground">备注（选填）</span>
          <input
            aria-label="备注"
            className="field"
            placeholder="例如：反向代理与站点托管（勿填密码或私钥）"
            maxLength={240}
            value={note}
            disabled={busy}
            onChange={(e) => {
              setNote(e.target.value);
              if (err) setErr("");
            }}
          />
        </label>

        {err && <AlertBanner variant="warning" compact>{err}</AlertBanner>}

        <p className="text-[11px] leading-relaxed text-muted-foreground">
          仅保存显示名、SSH 别名或 IP 与备注，不收集明文密码或私钥；SSH 登录鉴权复用本机 <code className="font-mono">~/.ssh/config</code>。也可直接对 Syn 说：「帮我把这台服务器加进设备页」。
        </p>
      </form>
    </Modal>
  );
}
