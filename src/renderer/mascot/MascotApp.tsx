import { useEffect, useRef, useState } from "react";
import { DEFAULT_MASCOT_STATE, type MascotRuntimeView } from "../../shared/contracts/mascot";
import { createMascotScene3D, type MascotSceneController } from "./MascotScene3D";

const DOUBLE_CLICK_MS = 240;
const DRAG_THRESHOLD_PX = 8;

export function MascotApp() {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<MascotSceneController | null>(null);
  const [view, setView] = useState<MascotRuntimeView>({
    state: DEFAULT_MASCOT_STATE,
    windowSize: 104,
    attachAngleDeg: 90,
    upsideDown: false,
    tucked: false,
    patrolling: false,
    menuOpen: false,
    dragSnapEdge: null,
    platform: window.synDesktop?.platform ?? "linux",
  });
  const [dropActive, setDropActive] = useState(false);
  const [isHit, setIsHit] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [loadError, setLoadError] = useState("");

  const lastHitRef = useRef(false);
  const lastHitCheckRef = useRef(0);
  const draggingRef = useRef(false);
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);
  const clickTimerRef = useRef<number | null>(null);
  const dragDepthRef = useRef(0);

  function finishDrag(triggerImpulse = true) {
    const wasDragging = draggingRef.current;
    pointerDownRef.current = null;
    draggingRef.current = false;
    setIsDragging(false);
    if (wasDragging) {
      window.synDesktop?.mascotDragEnd?.();
      if (triggerImpulse) sceneRef.current?.impulse(7.4);
    }
    return wasDragging;
  }

  useEffect(() => {
    const cursor = isDragging ? "grabbing" : isHit ? "pointer" : "default";
    document.documentElement.style.cursor = cursor;
    document.body.style.cursor = cursor;
    sceneRef.current?.setCursorStyle(cursor);
  }, [isDragging, isHit]);

  useEffect(() => {
    const onGlobalRelease = () => {
      if (draggingRef.current) finishDrag(true);
    };
    const onGlobalKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && draggingRef.current) finishDrag(false);
    };
    window.addEventListener("pointerup", onGlobalRelease, true);
    window.addEventListener("mouseup", onGlobalRelease, true);
    window.addEventListener("blur", onGlobalRelease);
    window.addEventListener("keydown", onGlobalKey);
    return () => {
      window.removeEventListener("pointerup", onGlobalRelease, true);
      window.removeEventListener("mouseup", onGlobalRelease, true);
      window.removeEventListener("blur", onGlobalRelease);
      window.removeEventListener("keydown", onGlobalKey);
    };
  }, []);

  useEffect(() => {
    document.documentElement.classList.add("mascot-window");
    return () => {
      document.documentElement.classList.remove("mascot-window");
    };
  }, []);

  useEffect(() => {
    let alive = true;
    const applyView = (next: MascotRuntimeView) => {
      if (!alive) return;
      setView(next);
      const ctrl = sceneRef.current;
      if (ctrl) {
        ctrl.setForm(next.state.form, true);
        ctrl.setAttachAngle(next.attachAngleDeg);
        ctrl.setTucked(next.tucked);
        ctrl.setPatrolling(next.patrolling);
      }
    };

    void window.synDesktop
      ?.mascotGetState?.()
      .then((initial) => {
        if (initial) applyView(initial);
      })
      .catch(() => {});

    const off = window.synDesktop?.onMascotState?.((next) => applyView(next));
    return () => {
      alive = false;
      off?.();
    };
  }, []);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;

    const loadGlbBuffer = async (): Promise<ArrayBuffer> => {
      if (window.synDesktop?.mascotLoadGlb) {
        const bytes = await window.synDesktop.mascotLoadGlb();
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return copy.buffer;
      }
      const res = await fetch("./assets/mascot/syn-mascot-v1.glb");
      if (!res.ok) throw Error(`GLB HTTP ${res.status}`);
      return res.arrayBuffer();
    };

    const ctrl = createMascotScene3D(el, {
      initialForm: view.state.form,
      initialAttachAngle: view.attachAngleDeg,
      loadGlbBuffer,
      onReady: () => setLoadError(""),
      onError: (err) => setLoadError(err instanceof Error ? err.message : String(err)),
    });
    sceneRef.current = ctrl;

    const ro = new ResizeObserver(() => ctrl.resize());
    ro.observe(el);

    return () => {
      ro.disconnect();
      ctrl.dispose();
      sceneRef.current = null;
      if (clickTimerRef.current !== null) {
        window.clearTimeout(clickTimerRef.current);
        clickTimerRef.current = null;
      }
    };
    // Mount 3D engine once; runtime state updates drive setters directly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function updateHit(hit: boolean) {
    if (hit !== lastHitRef.current) {
      lastHitRef.current = hit;
      setIsHit(hit);
      sceneRef.current?.setHovered(hit);
      window.synDesktop?.mascotSetHit?.(hit);
    }
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const nx = ((e.clientX - rect.left) / rect.width - 0.5) * 2;
      const ny = ((e.clientY - rect.top) / rect.height - 0.5) * 2;
      sceneRef.current?.setCursorNdc(nx, ny);
    }

    if ((pointerDownRef.current || draggingRef.current) && (e.buttons & 1) === 0) {
      finishDrag(true);
      return;
    }

    if (pointerDownRef.current && !draggingRef.current) {
      const dist = Math.hypot(e.clientX - pointerDownRef.current.x, e.clientY - pointerDownRef.current.y);
      if (dist > DRAG_THRESHOLD_PX) {
        draggingRef.current = true;
        setIsDragging(true);
        if (clickTimerRef.current !== null) {
          window.clearTimeout(clickTimerRef.current);
          clickTimerRef.current = null;
        }
        sceneRef.current?.impulse(5.5);
        window.synDesktop?.mascotDragStart?.();
      }
      return;
    }

    if (draggingRef.current) return;
    const now = performance.now();
    if (now - lastHitCheckRef.current < 28) return;
    lastHitCheckRef.current = now;
    const hit = sceneRef.current?.hitTest(e.clientX, e.clientY) ?? false;
    updateHit(hit);
  }

  function handlePointerLeave() {
    if (!draggingRef.current && !dropActive) updateHit(false);
  }

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    if (draggingRef.current) {
      finishDrag(false);
      return;
    }
    const hit = sceneRef.current?.hitTest(e.clientX, e.clientY) ?? lastHitRef.current;
    if (!hit) return;
    updateHit(true);
    pointerDownRef.current = { x: e.clientX, y: e.clientY };
    draggingRef.current = false;
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function handlePointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (draggingRef.current) {
      finishDrag(true);
      return;
    }
    if (!pointerDownRef.current) return;
    pointerDownRef.current = null;
    draggingRef.current = false;
    setIsDragging(false);

    // Distinguish single-click (toggle compact menu) vs double-click (Read Clipboard).
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
      sceneRef.current?.impulse(8.5);
      void window.synDesktop?.mascotReadClipboardAction?.();
      return;
    }

    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null;
      sceneRef.current?.impulse(5.8);
      void window.synDesktop?.mascotOpenMenu?.("actions");
    }, DOUBLE_CLICK_MS);
  }

  function handlePointerCancel(e: React.PointerEvent<HTMLDivElement>) {
    if (!pointerDownRef.current && !draggingRef.current) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    finishDrag(false);
  }

  function handleContextMenu(e: React.MouseEvent<HTMLDivElement>) {
    e.preventDefault();
    const hit = sceneRef.current?.hitTest(e.clientX, e.clientY) ?? lastHitRef.current;
    if (!hit) return;
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    sceneRef.current?.impulse(4.8);
    void window.synDesktop?.mascotOpenMenu?.("actions");
  }

  function handleDragEnter(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    dragDepthRef.current += 1;
    setDropActive(true);
    sceneRef.current?.setDropActive(true);
  }

  function handleDragOver(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!dropActive) {
      setDropActive(true);
      sceneRef.current?.setDropActive(true);
    }
  }

  function handleDragLeave(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDropActive(false);
      sceneRef.current?.setDropActive(false);
    }
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    dragDepthRef.current = 0;
    setDropActive(false);
    sceneRef.current?.setDropActive(false);
    sceneRef.current?.impulse(9.0);

    const uriList = e.dataTransfer.getData("text/uri-list") || "";
    const text = e.dataTransfer.getData("text/plain") || "";
    const html = e.dataTransfer.getData("text/html") || "";
    const titleMatch = html.match(/<a[^>]*>([^<]{1,160})<\/a>/i);
    const title = titleMatch?.[1]?.trim() || "";
    void window.synDesktop?.mascotHandleDrop?.({ text, uriList, title });
  }

  return (
    <div
      className={`relative h-screen w-screen select-none overflow-hidden bg-transparent ${
        isDragging ? "cursor-grabbing" : isHit ? "cursor-pointer" : "cursor-default"
      }`}
      style={{
        opacity: view.tucked ? (view.state.anchorZone === "free" ? 0.65 : 0.94) : 1,
        transition: "opacity 220ms ease",
      }}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onContextMenu={handleContextMenu}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div ref={stageRef} className="h-full w-full" />
      {isDragging && view.dragSnapEdge && (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute rounded-full bg-[#e54d2e]/90 shadow-[0_0_8px_rgba(229,77,46,0.75)] transition-all ${
            view.dragSnapEdge === "right"
              ? "inset-y-4 right-0.5 w-1"
              : view.dragSnapEdge === "left"
                ? "inset-y-4 left-0.5 w-1"
                : view.dragSnapEdge === "top"
                  ? "inset-x-4 top-0.5 h-1"
                  : "inset-x-4 bottom-0.5 h-1"
          }`}
        />
      )}
      {dropActive && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-2 rounded-full border-2 border-dashed border-[#e54d2e] bg-[#e54d2e]/10 transition-all"
        />
      )}
      {loadError && (
        <div className="pointer-events-none absolute inset-x-1 bottom-1 rounded bg-black/75 px-1.5 py-0.5 text-center text-[10px] text-white">
          3D 加载失败
        </div>
      )}
    </div>
  );
}
