import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "../../ui";

export function AccountMoreMenuPopover({
  triggerEl,
  locked,
  deleting,
  loginRunning,
  needsReloginButton,
  onClose,
  onRefresh,
  onAlias,
  onRelogin,
  onDelete,
}: {
  triggerEl: HTMLButtonElement;
  locked: boolean;
  deleting: boolean;
  loginRunning: boolean;
  needsReloginButton: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onAlias: () => void;
  onRelogin: () => void;
  onDelete: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; ready: boolean }>(() => {
    const r = triggerEl.getBoundingClientRect();
    return { top: r.bottom + 4, left: Math.max(8, r.right - 120), ready: false };
  });

  useLayoutEffect(() => {
    const update = () => {
      if (!triggerEl.isConnected) {
        onClose();
        return;
      }
      const r = triggerEl.getBoundingClientRect();
      const menuRect = menuRef.current?.getBoundingClientRect();
      const w = menuRect?.width || 120;
      const h = menuRect?.height || 132;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const spaceBelow = vh - r.bottom - 8;
      const spaceAbove = r.top - 8;
      const top =
        spaceBelow >= h || spaceBelow >= spaceAbove
          ? Math.max(8, Math.min(r.bottom + 4, vh - h - 8))
          : Math.max(8, r.top - h - 4);
      const left = Math.max(8, Math.min(r.right - w, vw - w - 8));
      setPos({ top, left, ready: true });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [triggerEl, onClose]);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || triggerEl.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        triggerEl.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [triggerEl, onClose]);

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      data-testid="account-more-popover"
      style={{ position: "fixed", top: pos.top, left: pos.left }}
      className={cn(
        "z-[120] min-w-28 rounded-lg hairline bg-popover p-1 text-xs shadow-lg",
        !pos.ready && "opacity-0",
      )}
    >
      <button
        type="button"
        role="menuitem"
        className="flex w-full rounded px-2.5 py-1.5 text-left text-[11px] hover:bg-accent"
        disabled={locked}
        onClick={() => {
          onClose();
          onRefresh();
        }}
      >
        刷新
      </button>
      <button
        type="button"
        role="menuitem"
        className="flex w-full rounded px-2.5 py-1.5 text-left text-[11px] hover:bg-accent"
        disabled={locked}
        onClick={() => {
          onClose();
          onAlias();
        }}
      >
        改别名
      </button>
      {needsReloginButton && (
        <button
          type="button"
          role="menuitem"
          className="flex w-full rounded px-2.5 py-1.5 text-left text-[11px] hover:bg-accent"
          disabled={locked || loginRunning}
          onClick={() => {
            onClose();
            onRelogin();
          }}
        >
          重新登录
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        data-testid="account-delete-btn"
        className="flex w-full rounded px-2.5 py-1.5 text-left text-[11px] text-destructive hover:bg-destructive/10"
        disabled={locked || deleting}
        onClick={() => {
          onClose();
          onDelete();
        }}
      >
        删除账号
      </button>
    </div>,
    document.body,
  );
}
