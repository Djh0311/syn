import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { X } from "lucide-react";
import { toast } from "sonner";
import type { PermissionMode, ProjectRecord } from "../../shared/protocol";
import {
  deleteProject,
  errorLabel,
  updateProject,
  useWorkbench,
} from "../store/workbenchStore";
import { PermissionPicker } from "./ChatCore/PermissionPicker";
import { Btn, useDismiss } from "../ui";
import { AlertBanner } from "../ui";

const POPOVER_WIDTH = 288;
const ESTIMATED_HEIGHT = 280;
const VIEWPORT_MARGIN = 8;
const TITLEBAR_CLEARANCE = 44;

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, max));
}

export function ProjectSettingsPopover({
  anchorRect,
  nodeId,
  project,
  close,
}: {
  anchorRect: { top: number; left: number; bottom: number; right: number };
  nodeId: string;
  project: ProjectRecord;
  close: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState(() => ({
    left: anchorRect.right + 6,
    top: Math.max(TITLEBAR_CLEARANCE, anchorRect.top),
  }));
  const [name, setName] = useState(project.name);
  const [mode, setMode] = useState(project.defaultPermissionMode);
  const globalMode = useWorkbench((s) => s.nodes[nodeId]?.snapshot?.settings?.defaultPermissionMode);
  const [busy, setBusy] = useState(false);
  const [permissionBusy, setPermissionBusy] = useState(false);
  const [error, setError] = useState("");

  const permissionMenuRef = useMemo<RefObject<HTMLElement | null>>(
    () =>
      ({
        get current() {
          const trigger = root.current?.querySelector('[role="combobox"][aria-label="默认权限模式"]');
          const listboxId = trigger?.getAttribute("aria-controls");
          const listbox = listboxId ? document.getElementById(listboxId) : null;
          return (listbox?.closest(".fixed") as HTMLElement | null) ?? null;
        },
        set current(_value: HTMLElement | null) {},
      }) as RefObject<HTMLElement | null>,
    [],
  );

  useDismiss(true, close, [root, permissionMenuRef]);

  useEffect(() => {
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (root.current?.contains(target) || permissionMenuRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest("#workbench-sidebar")) {
        close();
      }
    };
    window.addEventListener("scroll", onScroll, true);
    return () => window.removeEventListener("scroll", onScroll, true);
  }, [close, permissionMenuRef]);

  useEffect(() => {
    setName(project.name);
  }, [project.projectId, project.name]);

  useEffect(() => {
    setMode(project.defaultPermissionMode);
  }, [project.projectId, project.defaultPermissionMode]);

  useLayoutEffect(() => {
    function place() {
      const viewportWidth = window.innerWidth || 1024;
      const viewportHeight = window.innerHeight || 768;
      const width = Math.min(POPOVER_WIDTH, Math.max(0, viewportWidth - VIEWPORT_MARGIN * 2));
      const height = root.current?.offsetHeight || ESTIMATED_HEIGHT;
      let left = anchorRect.right + 6;
      if (left + width > viewportWidth - VIEWPORT_MARGIN) {
        const flippedLeft = anchorRect.left - width - 6;
        left = flippedLeft >= VIEWPORT_MARGIN ? flippedLeft : viewportWidth - width - VIEWPORT_MARGIN;
      }
      left = clamp(left, VIEWPORT_MARGIN, Math.max(VIEWPORT_MARGIN, viewportWidth - width - VIEWPORT_MARGIN));

      let top = anchorRect.top - 2;
      if (top + height > viewportHeight - VIEWPORT_MARGIN) {
        top = anchorRect.bottom - height + 2;
      }
      const maxTop = Math.max(TITLEBAR_CLEARANCE, viewportHeight - height - VIEWPORT_MARGIN);
      top = clamp(top, TITLEBAR_CLEARANCE, maxTop);

      setPosition((current) =>
        Math.abs(current.left - left) < 0.5 && Math.abs(current.top - top) < 0.5 ? current : { left, top },
      );
    }
    place();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    if (root.current) observer?.observe(root.current);
    window.addEventListener("resize", place);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [anchorRect.top, anchorRect.left, anchorRect.bottom, anchorRect.right]);

  const trimmedName = name.trim();
  const canSaveName = !busy && !!trimmedName && trimmedName !== project.name.trim();

  async function saveName() {
    if (!canSaveName) return;
    setBusy(true);
    setError("");
    try {
      await updateProject(nodeId, project.projectId, { name: trimmedName });
      toast.success("项目设置已保存");
    } catch (e) {
      setError(errorLabel(e));
    } finally {
      setBusy(false);
    }
  }

  async function savePermissionMode(next: PermissionMode) {
    setMode(next);
    if ((project.defaultPermissionMode ?? null) === next) return;
    setPermissionBusy(true);
    setError("");
    try {
      await updateProject(nodeId, project.projectId, { defaultPermissionMode: next });
    } catch (e) {
      setMode(project.defaultPermissionMode);
      setError(errorLabel(e));
    } finally {
      setPermissionBusy(false);
    }
  }

  async function manage(action: "archive" | "delete") {
    setBusy(true);
    setError("");
    try {
      if (action === "archive") {
        const archiving = !project.archived;
        await updateProject(nodeId, project.projectId, { archived: archiving });
        toast.success(archiving ? `已归档项目「${project.name}」` : `已恢复项目「${project.name}」`, {
          description: archiving ? "可在「已归档」页随时恢复" : "已重新出现在对话列表",
          action: {
            label: "撤销",
            onClick: () =>
              void updateProject(nodeId, project.projectId, { archived: !archiving })
                .then(() => toast.success(archiving ? `已恢复项目「${project.name}」` : `已归档项目「${project.name}」`))
                .catch((e) => toast.error(errorLabel(e))),
          },
        });
      } else {
        await deleteProject(nodeId, project.projectId);
        toast.success(`已将项目「${project.name}」移入回收站`, {
          description: "30 天内可在「历史与撤销 → 回收站」恢复，磁盘目录保留",
        });
      }
      close();
    } catch (e) {
      setError(errorLabel(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div
        ref={root}
        role="dialog"
        aria-label="项目设置"
        data-testid="project-settings-popover"
        style={{ left: position.left, top: position.top, maxWidth: "calc(100vw - 16px)" }}
        className="fixed z-50 max-h-[calc(100vh-56px)] w-72 overflow-y-auto rounded-xl border bg-popover p-3 text-xs shadow-xl space-y-2.5"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-semibold text-foreground">项目设置</h2>
          <button
            type="button"
            aria-label="关闭项目设置"
            title="关闭项目设置"
            onClick={close}
            className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X size={12} />
          </button>
        </div>

        <div className="grid gap-1">
          <span className="text-muted-foreground">项目名称</span>
          <div className="flex min-w-0 items-center gap-1.5">
            <input
              aria-label="项目名称"
              value={name}
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key !== "Enter") return;
                e.preventDefault();
                void saveName();
              }}
              className="field min-w-0 flex-1 !px-2 !py-1 text-xs"
            />
            <Btn
              variant="solid"
              size="xs"
              disabled={!canSaveName}
              loading={busy && canSaveName}
              onClick={() => void saveName()}
            >
              保存
            </Btn>
          </div>
        </div>

        <label className="grid gap-1">
          <span className="text-muted-foreground">默认权限模式</span>
          <PermissionPicker
            project
            value={mode}
            inherited={globalMode}
            disabled={busy || permissionBusy}
            change={(next) => void savePermissionMode(next)}
          />
          <span className="text-[10.5px] text-muted-foreground/80">新对话默认用它，单个对话可另改</span>
        </label>

        <p className="truncate text-muted-foreground" title={project.cwd} dir="ltr">
          目录：{project.cwd}
        </p>

        {!project.isSystem && (
          <div className="flex gap-1.5 pt-0.5">
            <Btn variant="outline" size="xs" className="flex-1" disabled={busy} onClick={() => void manage("archive")}>
              {project.archived ? "恢复项目" : "归档项目"}
            </Btn>
            <Btn variant="danger" size="xs" className="flex-1" disabled={busy} onClick={() => void manage("delete")}>
              移入回收站
            </Btn>
          </div>
        )}
        {error && (
          <AlertBanner variant="error">
            {error}
          </AlertBanner>
        )}
      </div>
    </>
  );
}
