import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, X } from "lucide-react";
import { Btn, cn } from "./primitives";
import { isWindowsDesktop } from "./shellChrome";

export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  wide = false,
  className,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  wide?: boolean;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const backdropDown = useRef(false);
  const portalHost = useMemo(() => {
    if (typeof document === "undefined") return null;
    const host = document.createElement("div");
    host.dataset.synModalHost = "";
    return host;
  }, []);

  useLayoutEffect(() => {
    if (!open || !portalHost || !document.body) return;
    document.body.appendChild(portalHost);
    return () => {
      portalHost.remove();
    };
  }, [open, portalHost]);

  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[aria-modal="true"]');
      if (
        e.key !== "Escape" ||
        e.isComposing ||
        e.keyCode === 229 ||
        e.defaultPrevented ||
        dialogs[dialogs.length - 1] !== dialog.current
      ) {
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose, open]);

  if (!open) return null;
  const win = isWindowsDesktop();
  const modal = (
    <div
      className={cn(
        "fixed z-50 flex items-center justify-center bg-background/75 syn-backdrop-in",
        win ? "inset-x-0 bottom-0 top-10" : "inset-0",
      )}
      onPointerDown={(e) => {
        backdropDown.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (backdropDown.current && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cn(
          wide ? "w-[720px]" : "w-[480px]",
          "flex max-w-[95vw] flex-col overflow-hidden rounded-2xl hairline bg-card shadow-2xl syn-modal-in",
          win ? "max-h-[min(85vh,calc(100vh-56px))]" : "max-h-[min(85vh,calc(100vh-32px))]",
          className,
        )}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between border-b px-5 py-3.5">
          <div className="text-sm font-medium">{title}</div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="text-muted-foreground hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="flex shrink-0 justify-end gap-2 border-t px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
  return portalHost && typeof document !== "undefined" && document.body ? createPortal(modal, portalHost) : modal;
}

export function SideDrawer({
  open,
  onClose,
  title,
  children,
  className,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  className?: string;
}) {
  const drawerRef = useRef<HTMLDivElement>(null);
  const backdropDown = useRef(false);

  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[aria-modal="true"]');
      if (
        e.key !== "Escape" ||
        e.isComposing ||
        e.keyCode === 229 ||
        e.defaultPrevented ||
        dialogs[dialogs.length - 1] !== drawerRef.current
      ) {
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [open, onClose]);

  if (!open) return null;
  const win = isWindowsDesktop();
  return (
    <div className="pointer-events-none fixed inset-0 z-40">
      <div
        className={cn(
          "pointer-events-auto absolute inset-x-0 bottom-0 bg-background/40 syn-backdrop-in",
          win ? "top-10" : "top-0",
        )}
        onPointerDown={(e) => {
          backdropDown.current = e.target === e.currentTarget;
        }}
        onClick={(e) => {
          if (backdropDown.current && e.target === e.currentTarget) onClose();
        }}
      />
      <div
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cn(
          "pointer-events-auto absolute right-0 flex w-[520px] max-w-[92vw] flex-col bg-card shadow-2xl syn-drawer-in xl:w-[580px]",
          win ? "bottom-0 top-10 rounded-tl-2xl" : "inset-y-0",
          className,
        )}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between bg-sidebar/60 px-4 py-3">
          <div className="min-w-0 truncate text-sm font-medium">{title}</div>
          <button
            type="button"
            aria-label="关闭"
            title="关闭（Esc）"
            onClick={onClose}
            className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export interface ConfirmOptions {
  title: string;
  /** Plain-language consequence: what is lost and whether it can be recovered. */
  consequence: ReactNode;
  confirmLabel: string;
  /** "danger" for loss/irreversible actions, "normal" for reversible ones. */
  tone?: "danger" | "normal";
}

/** Second-step confirmation for actions that lose work. Escape, backdrop and 取消 all back out safely. */
export function ConfirmDialog({
  open,
  options,
  onConfirm,
  onClose,
}: {
  open: boolean;
  options?: ConfirmOptions;
  onConfirm: () => void | Promise<unknown>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  if (!open || !options) return null;
  const danger = (options.tone ?? "danger") === "danger";
  async function go() {
    setBusy(true);
    try {
      await onConfirm();
      onClose();
    } catch {
      /* The caller reports the failure; keep the dialog so the user can retry or cancel. */
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      open
      title={options.title}
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <Btn variant="outline" disabled={busy} onClick={onClose}>
            取消
          </Btn>
          <Btn variant={danger ? "danger-solid" : "solid"} loading={busy} onClick={() => void go()}>
            {options.confirmLabel}
          </Btn>
        </>
      }
    >
      <div className="flex gap-3 text-sm leading-6">
        {danger && <AlertTriangle aria-hidden className="mt-1 size-4 shrink-0 text-destructive" />}
        <div className="text-foreground/90">{options.consequence}</div>
      </div>
    </Modal>
  );
}

/** `const [confirmUi, confirm] = useConfirm();` then `if (await confirm({...})) doIt();` */
export function useConfirm(): [ReactNode, (options: ConfirmOptions) => Promise<boolean>] {
  const [pending, setPending] = useState<{ options: ConfirmOptions; resolve: (ok: boolean) => void }>();
  const ask = useCallback(
    (options: ConfirmOptions) => new Promise<boolean>((resolve) => setPending({ options, resolve })),
    [],
  );
  const ui = (
    <ConfirmDialog
      open={!!pending}
      options={pending?.options}
      onConfirm={() => {
        pending?.resolve(true);
      }}
      onClose={() => {
        pending?.resolve(false);
        setPending(undefined);
      }}
    />
  );
  return [ui, ask];
}
