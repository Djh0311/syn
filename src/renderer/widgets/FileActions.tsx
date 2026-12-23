import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { isSystemOpenSafePath, type ExtendedFilePreviewResponse } from "../../shared/fileLinkProtocol";
import { RemoteHttpError } from "../../shared/remoteClient";
import { formatBytes } from "../../shared/format";
import { client, errorLabel, saveFileToDesktop } from "../store/workbenchStore";
import { readFileBytesParallel, type FileTransferDetail, type NodeFileScope } from "../store/fileTransfer";
import { Btn } from "../ui";

function copyFailure(error: unknown) {
  if (error instanceof RemoteHttpError) {
    if (error.status === 403) return "没有读取该文件的权限";
    if (error.status === 401 || error.status === 409) return errorLabel(error);
    if (error.status === 504) return "读取来源文件超时，请重新复制";
  }
  const message = String(error);
  if (/ENOSPC/.test(message)) return "目标磁盘空间不足";
  if (/EACCES|EPERM/.test(message)) return "没有写入权限";
  if (/内核连接失败|fetch failed|failed to fetch|ECONNRESET|ECONNREFUSED|socket hang up|无法连接/i.test(message))
    return "连接中断，来源机器恢复后请重新复制";
  if (/文件校验失败|传输不完整|文件未传完整/.test(message)) return "文件校验未通过，请重新复制";
  if (/目标文件已变化|不同于原件/.test(message)) return "请重新选择保存位置，避开原件和已变化的文件";
  return errorLabel(error);
}

export function FileActions({ nodeId, projectId, threadId, nodeScope, nodePath, localPath, nodeLabel, preview, online }: {
  nodeId: string; projectId?: string; threadId?: string; nodeScope?: NodeFileScope; nodePath?: string; localPath?: string; nodeLabel?: string;
  preview: ExtendedFilePreviewResponse; online: boolean;
}) {
  const desktop = window.synDesktop;
  const [written, setWritten] = useState<number>();
  const [detail, setDetail] = useState<FileTransferDetail>();
  const progress = (bytes: number) => setWritten(bytes);
  const onProgressDetail = (next: FileTransferDetail) => setDetail(next);
  const pending = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => pending.current?.abort(), []);
  async function stageRemoteCopy(mode: "open" | "copy") {
    if (pending.current || !desktop?.stageTempFileCopy) return;
    const controller = new AbortController();
    pending.current = controller;
    setWritten(0);
    setDetail(undefined);
    try {
      if (preview.sizeBytes > 512 * 1024 * 1024) throw new Error("文件超过 512 MiB 跨机副本上限，请改用「保存到本机」");
      const bytes = await readFileBytesParallel(client(nodeId), {
        projectId, threadId, nodeScope, nodePath, preview, signal: controller.signal, progress, onProgressDetail,
      });
      controller.signal.throwIfAborted();
      const name = preview.relPath.split("/").pop() || "file";
      await desktop.stageTempFileCopy({
        suggestedName: name,
        bytes,
        sourceLabel: nodeLabel,
        copyToClipboard: mode === "copy",
        openWithSystem: mode === "open",
      });
      if (mode === "copy") {
        toast.success(nodeLabel ? `已复制文件副本到本机剪贴板（来自 ${nodeLabel}）` : "已复制文件副本到本机剪贴板");
      } else {
        toast.success(nodeLabel ? `已用本机应用打开副本（来自 ${nodeLabel}）` : "已用本机应用打开副本");
      }
    } catch (e) {
      if (!controller.signal.aborted) toast.error(copyFailure(e));
    } finally {
      pending.current = undefined;
      setWritten(undefined);
      setDetail(undefined);
    }
  }
  async function copyFile() {
    if (pending.current || !desktop?.fileSave) return;
    const controller = new AbortController();
    pending.current = controller;
    setWritten(0);
    setDetail(undefined);
    try {
      const path = await saveFileToDesktop(nodeId, desktop.fileSave, {
        projectId, threadId, nodeScope, nodePath, preview, sourcePath: localPath, signal: controller.signal, progress, onProgressDetail,
      });
      if (path) toast.success("文件已保存", { description: path, action: desktop.showItemInFolder ? {
        label: "查看", onClick: () => void desktop.showItemInFolder(path).catch((e) => toast.error(errorLabel(e))),
      } : undefined });
    } catch (e) {
      if (!controller.signal.aborted) {
        toast.error(copyFailure(e));
      }
    } finally {
      pending.current = undefined;
      setWritten(undefined);
      setDetail(undefined);
    }
  }
  const path = localPath ?? preview.absPath;
  return <div className="mb-2 flex flex-wrap items-center gap-1.5">
    {path && <Btn size="xs" data-testid="file-copy-path" onClick={async () => {
      try { await navigator.clipboard.writeText(path); toast.success("已复制路径"); }
      catch { toast.error("路径复制失败"); }
    }}>{localPath ? "复制路径" : "复制源路径"}</Btn>}
    {localPath && desktop?.openFilePath && isSystemOpenSafePath(preview.relPath) &&
      <Btn size="xs" onClick={() => void desktop.openFilePath(localPath).catch((e) => toast.error(errorLabel(e)))}>用系统应用打开</Btn>}
    {!localPath && desktop?.stageTempFileCopy && isSystemOpenSafePath(preview.relPath) &&
      <Btn size="xs" disabled={!online} title={!online ? "来源机器离线" : "下载临时副本并用本机应用打开"} onClick={() => void stageRemoteCopy("open")}>用系统应用打开（副本）</Btn>}
    {localPath && desktop?.copyFile &&
      <Btn size="xs" onClick={() => void desktop.copyFile!(localPath).then(() => toast.success("已复制文件"), (e) => toast.error(errorLabel(e)))}>复制文件</Btn>}
    {!localPath && desktop?.stageTempFileCopy &&
      <Btn size="xs" disabled={!online} title={!online ? "来源机器离线" : "复制单文件副本到本机剪贴板"} onClick={() => void stageRemoteCopy("copy")}>复制文件（副本）</Btn>}
    {written === undefined ? desktop?.fileSave && (
      <Btn size="xs" disabled={!online} title={!online ? "来源机器离线" : undefined} onClick={() => void copyFile()}>
          {localPath ? "另存为" : desktop.platform === "darwin" ? "复制到这台 Mac" : "复制到这台电脑"}
        </Btn>
      ) : <><span role="status">{formatBytes(written)} / {formatBytes(preview.sizeBytes)} · {formatBytes(detail?.bytesPerSecond ?? 0)}/s
          {detail && <span className="ml-1 text-muted-foreground">{detail.concurrency} 路 · 重试 {detail.retriedChunks} 片</span>}</span>
          <Btn size="xs" onClick={() => pending.current?.abort()}>取消复制</Btn></>}
  </div>;
}
