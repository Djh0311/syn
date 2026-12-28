import { preserveFileClickSelection } from "../store/messageFiles";
import { toast } from "sonner";
import { extOfPath, parseFileReference, type ResolvedCandidateResult } from "../../shared/fileLinkProtocol";
import { RemoteHttpError } from "../../shared/remoteClient";
import {
  mintNodeHtmlPreview,
  type MintHtmlPreviewResponse,
} from "../store/apiClient";
import {
  getNodeActiveOrigin,
  openFilePreview,
  resolveProjectFiles,
  useWorkbench,
} from "../store/workbenchStore";

export const DEFAULT_LOCAL_KERNEL_ORIGIN = "http://127.0.0.1:18940";

export function resolveDesktopPlatform(explicit?: string): string {
  if (explicit) return explicit;
  const winPlat = typeof window !== "undefined" ? window.synDesktop?.platform : undefined;
  if (winPlat) return winPlat;
  const navPlat = typeof navigator !== "undefined" ? navigator.platform : "";
  if (/mac/i.test(navPlat)) return "darwin";
  if (/win/i.test(navPlat)) return "win32";
  if (/linux/i.test(navPlat)) return "linux";
  return "";
}

export function matchesLocalDesktopOsPath(absPath: string, platform?: string): boolean {
  if (!absPath) return false;
  const plat = resolveDesktopPlatform(platform);
  if (plat === "darwin") {
    return /^\/(?:Users|Volumes|Applications|private\/(?:var|tmp))\//.test(absPath) || /^~\//.test(absPath);
  }
  if (plat === "win32") {
    return /^[A-Za-z]:[\\/]/.test(absPath) || /^\\\\(?:wsl\.localhost|wsl\$)\\/i.test(absPath);
  }
  if (plat === "linux") {
    return /^\/home\//.test(absPath) || /^~\//.test(absPath);
  }
  return false;
}

export type { MintHtmlPreviewResponse };

export interface OpenHtmlPreviewOptions {
  nodeId?: string;
  projectId?: string;
  threadId?: string;
  relPath?: string;
  kbRelPath?: string;
  absPath?: string;
  fallbackOpenSource?: () => void;
}

const NON_LOCAL_SCHEME_RE = /^(?:https?:|blob:|data:|javascript:|vbscript:|mailto:)/i;

function normalizePosixRel(raw: string): string | null {
  const parts: string[] = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.length ? parts.join("/") : null;
}

export function isHtmlExt(ext: string): boolean {
  return ext === "html" || ext === "htm";
}

export function isHtmlPreviewPath(raw?: string): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || NON_LOCAL_SCHEME_RE.test(trimmed)) return false;
  let candidate = trimmed;
  if (/^file:/i.test(candidate)) {
    try {
      candidate = decodeURIComponent(candidate);
    } catch {
      return false;
    }
  }
  const ref = parseFileReference(candidate);
  const target = ref ? ref.file : candidate.replace(/[?#].*$/, "");
  return isHtmlExt(extOfPath(target));
}

export function isHtmlPreviewCandidateCode(raw: string): boolean {
  if (!raw || raw !== raw.trim() || raw.length > 260) return false;
  if (/[()=,;<>|\x00-\x1f]/.test(raw) || NON_LOCAL_SCHEME_RE.test(raw)) return false;
  const ref = parseFileReference(raw);
  return !!ref && !/[()=,;<>|]/.test(ref.file) && extOfPath(ref.file) === "htm";
}

export function extractHtmlAbsPath(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || NON_LOCAL_SCHEME_RE.test(trimmed)) return null;
  const parsed = parseFileReference(trimmed);
  const candidate = parsed?.file ?? trimmed.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/, "");
  if (!candidate) return null;
  if (/^(?:\/(?!\/)|[A-Za-z]:[\\/])/.test(candidate)) {
    if (!/^file:/i.test(trimmed) && /^[A-Za-z]:\\/.test(trimmed)) {
      return trimmed.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/, "");
    }
    return candidate;
  }
  if (/^~\//.test(candidate)) {
    return candidate;
  }
  return null;
}

export function resolveKbHtmlRelPath(candidate: string, currentKbDocPath?: string): string | null {
  const ref = parseFileReference(candidate);
  if (!ref?.file) return null;
  const clean = ref.file.replaceAll("\\", "/");
  if (clean.startsWith("/") || clean.startsWith("~/") || /^[a-z]:\//i.test(clean)) return null;
  const attempts: string[] = [];
  if (currentKbDocPath && currentKbDocPath.includes("/")) {
    const dir = currentKbDocPath.slice(0, currentKbDocPath.lastIndexOf("/"));
    const rel = normalizePosixRel(`${dir}/${clean}`);
    if (rel) attempts.push(rel);
  }
  const fromRoot = normalizePosixRel(clean);
  if (fromRoot && !attempts.includes(fromRoot)) attempts.push(fromRoot);
  return attempts.find((p) => isHtmlExt(extOfPath(p))) ?? null;
}

export async function mintHtmlPreviewUrl(
  nodeId: string,
  payload: {
    projectId?: string;
    relPath?: string;
    kbRelPath?: string;
    absPath?: string;
    threadId?: string;
  },
): Promise<{ url: string; minted: MintHtmlPreviewResponse }> {
  const node = useWorkbench.getState().nodes[nodeId];
  if (!node?.config.baseUrl) {
    throw new Error("目标节点未连接或缺少服务地址");
  }
  const minted = await mintNodeHtmlPreview(nodeId, payload);
  const origin = getNodeActiveOrigin(nodeId) ?? new URL(node.config.baseUrl).origin;
  const previewUrl = new URL(minted.path, origin);
  if (!previewUrl.pathname.endsWith("/")) {
    previewUrl.pathname = `${previewUrl.pathname}/`;
  }
  if (
    previewUrl.origin !== origin ||
    !["http:", "https:"].includes(previewUrl.protocol) ||
    !previewUrl.pathname.startsWith("/api/preview-html/")
  ) {
    throw new Error("无效的 HTML 预览地址");
  }
  return { url: previewUrl.href, minted };
}

export async function openExternalHtmlUrl(previewUrl: string): Promise<void> {
  if (typeof window !== "undefined" && window.synDesktop?.openExternal) {
    await window.synDesktop.openExternal(previewUrl);
    return;
  }
  if (typeof window !== "undefined" && typeof window.open === "function") {
    window.open(previewUrl, "_blank", "noopener,noreferrer");
    return;
  }
  throw new Error("当前环境不支持打开浏览器");
}

export async function openHtmlPreviewInBrowser(opts: OpenHtmlPreviewOptions): Promise<boolean> {
  const { nodeId, projectId, threadId, relPath, kbRelPath, absPath, fallbackOpenSource } = opts;
  if (!nodeId) {
    toast.error("当前节点不可用");
    return false;
  }
  const payload = kbRelPath
    ? { kbRelPath }
    : relPath && projectId
      ? { projectId, relPath, ...(threadId ? { threadId } : {}) }
      : absPath
        ? { ...(projectId ? { projectId } : {}), ...(threadId ? { threadId } : {}), absPath }
        : undefined;

  if (!payload) {
    toast.error("缺少有效的 HTML 文件路径");
    return false;
  }

  try {
    const { url } = await mintHtmlPreviewUrl(nodeId, payload);
    await openExternalHtmlUrl(url);
    return true;
  } catch (err) {
    if (err instanceof RemoteHttpError && err.status === 403) {
      toast.error("来源设备未允许预览这个 HTML 文件");
      return false;
    }
    if (
      err instanceof RemoteHttpError &&
      err.status === 404 &&
      err.detail === "Not found" &&
      fallbackOpenSource
    ) {
      fallbackOpenSource();
      toast.info("当前节点暂不支持浏览器直开 HTML，已切换为源码预览");
      return false;
    }
    const msg =
      err instanceof RemoteHttpError && err.status === 404
          ? "找不到目标 HTML 文件"
          : "无法在浏览器中打开 HTML 文件";
    if (fallbackOpenSource) {
      toast.error(msg, {
        action: {
          label: "查看源码",
          onClick: fallbackOpenSource,
        },
      });
    } else {
      toast.error(msg);
    }
    return false;
  }
}

export function tryOpenResolvedHtmlMatch(opts: {
  nodeId: string;
  projectId?: string;
  threadId?: string;
  match: {
    relPath: string;
    absPath: string;
    scope?: "project" | "worktree" | "kb" | "user_root";
    nodePath?: string;
    targetNodeId?: string;
    targetProjectId?: string;
    targetThreadId?: string;
    kbRelPath?: string;
  };
  onOpenKbDoc?: (relPath: string) => void;
}): boolean {
  const { nodeId, projectId, threadId, match, onOpenKbDoc } = opts;
  const targetNodeId = match.targetNodeId ?? nodeId;
  if (match.scope === "kb" || (!match.scope && match.kbRelPath)) {
    const kbRel = match.kbRelPath ?? match.relPath;
    if (!isHtmlPreviewPath(kbRel)) return false;
    void openHtmlPreviewInBrowser({
      nodeId: targetNodeId,
      kbRelPath: kbRel,
      fallbackOpenSource: () => {
        if (onOpenKbDoc) onOpenKbDoc(kbRel);
        else if (projectId) openFilePreview({ preserveMainSelection: preserveFileClickSelection(), nodeId: targetNodeId, projectId, threadId, relPath: kbRel, kbRelPath: kbRel });
      },
    });
    return true;
  }
  if (match.scope === "user_root") {
    const absPath = match.nodePath ?? match.absPath;
    if (!absPath || !isHtmlPreviewPath(absPath)) return false;
    void openHtmlPreviewInBrowser({
      nodeId: targetNodeId,
      absPath,
    });
    return true;
  }
  if (!isHtmlPreviewPath(match.relPath)) return false;
  const targetProject = match.targetProjectId ?? projectId;
  const targetThread = match.targetProjectId ? match.targetThreadId : threadId;
  if (!targetProject) {
    const absPath = match.nodePath ?? match.absPath;
    if (!absPath) return false;
    void openHtmlPreviewInBrowser({ nodeId: targetNodeId, absPath });
    return true;
  }
  void openHtmlPreviewInBrowser({
    nodeId: targetNodeId,
    projectId: targetProject,
    threadId: targetThread,
    relPath: match.relPath,
    fallbackOpenSource: () => openFilePreview({ preserveMainSelection: preserveFileClickSelection(), nodeId: targetNodeId, projectId: targetProject, threadId: targetThread ?? null, relPath: match.relPath }),
  });
  return true;
}

export async function openHtmlHrefCandidate(opts: {
  nodeId?: string;
  projectId?: string;
  threadId?: string;
  kbDocPath?: string;
  href: string;
  onAmbiguous?: (result: ResolvedCandidateResult) => void;
}): Promise<boolean> {
  const { nodeId, projectId, threadId, kbDocPath, href } = opts;
  if (!nodeId) {
    toast.error("当前节点不可用");
    return false;
  }

  const absPath = extractHtmlAbsPath(href);
  if (absPath) {
    return openHtmlPreviewInBrowser({ nodeId, projectId, threadId, absPath });
  }

  if (kbDocPath) {
    const kbRel = resolveKbHtmlRelPath(href, kbDocPath);
    if (kbRel) {
      return openHtmlPreviewInBrowser({ nodeId, projectId, threadId, kbRelPath: kbRel });
    }
  }

  if (projectId) {
    try {
      const resolved = await resolveProjectFiles(nodeId, projectId, { candidates: [href], threadId });
      const first = resolved.results[0];
      if (first && (first.status === "ambiguous" || first.matches.length > 1)) {
        if (opts.onAmbiguous && first.matches.length) opts.onAmbiguous({ ...first, status: "ambiguous" });
        else toast.error("有多个同名文件，请指定完整路径");
        return false;
      }
      if (first?.status === "resolved" && first.matches.length === 1) {
        const m = first.matches[0];
        const targetNodeId = m.targetNodeId ?? nodeId;
        if (m.scope === "kb" || (!m.scope && m.kbRelPath)) {
          return openHtmlPreviewInBrowser({
            nodeId: targetNodeId,
            kbRelPath: m.kbRelPath ?? m.relPath,
          });
        }
        if (m.scope === "user_root") {
          return openHtmlPreviewInBrowser({
            nodeId: targetNodeId,
            absPath: m.nodePath ?? m.absPath,
          });
        }
        const targetProject = m.targetProjectId ?? projectId;
        const targetThread = m.targetProjectId ? m.targetThreadId : threadId;
        return openHtmlPreviewInBrowser({
          nodeId: targetNodeId,
          projectId: targetProject,
          threadId: targetThread,
          relPath: m.relPath,
          fallbackOpenSource: () => openFilePreview({ preserveMainSelection: preserveFileClickSelection(), nodeId: targetNodeId, projectId: targetProject, threadId: targetThread ?? null, relPath: m.relPath }),
        });
      }
      if (first?.status === "outside") {
        toast.error("该 HTML 文件不在允许预览的项目或知识库目录内");
        return false;
      }
    } catch {
      /* Fallback to direct mint with parsed relative path. */
    }
    const parsed = parseFileReference(href);
    const cleanRel = (parsed?.file ?? href.replace(/[?#].*$/, "")).replace(/^\/+/, "");
    if (cleanRel) {
      return openHtmlPreviewInBrowser({
        nodeId,
        projectId,
        threadId,
        relPath: cleanRel,
        fallbackOpenSource: () => openFilePreview({ preserveMainSelection: preserveFileClickSelection(), nodeId, projectId, threadId: threadId ?? null, relPath: cleanRel }),
      });
    }
  }

  toast.error("无法定位该 HTML 文件");
  return false;
}
