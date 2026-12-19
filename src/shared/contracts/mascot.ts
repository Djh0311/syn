export type MascotForm = "ink" | "hood" | "hover" | "bat";
export type MascotAutoMorphMinutes = 0 | 15 | 30 | 60;
export type MascotBehaviorMode = "patrol" | "quiet";
export type MascotAnchorZone =
  | "free"
  | "screen-left"
  | "screen-right"
  | "screen-top"
  | "screen-bottom"
  | "syn-top"
  | "syn-left"
  | "syn-right"
  | "syn-bottom"
  | "syn-top-out"
  | "syn-left-out"
  | "syn-right-out"
  | "syn-bottom-out";

export type MascotSnapEdge = "left" | "right" | "top" | "bottom" | null;

export type MascotMenuMode = "actions" | "settings" | "drop-preview";

export interface MascotRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MascotState {
  enabled: boolean;
  form: MascotForm;
  sizeScale: number;
  autoMorphMinutes: MascotAutoMorphMinutes;
  behaviorMode: MascotBehaviorMode;
  hideWhenQuiet: boolean;
  anchorZone: MascotAnchorZone;
  anchorRatio: number;
  freeX?: number;
  freeY?: number;
  /** Bound bot key in "<nodeId>:<botId>" format for mascot quick chat / quote-to-AI. */
  boundBotKey?: string;
}

export type MascotAttachAngle = 0 | 90 | -90 | 180;

export interface MascotRuntimeView {
  state: MascotState;
  windowSize: number;
  attachAngleDeg: MascotAttachAngle;
  upsideDown: boolean;
  tucked: boolean;
  patrolling: boolean;
  menuOpen: boolean;
  dragSnapEdge?: MascotSnapEdge;
  platform: string;
}

export interface MascotClipPayload {
  kind: "url" | "text";
  text: string;
  url?: string;
  title?: string;
  source?: "browser" | "drop" | "clipboard";
}

export interface MascotMenuPayload {
  mode: MascotMenuMode;
  clip?: MascotClipPayload | null;
  notice?: string;
}

export interface MascotActionResult {
  ok: boolean;
  message: string;
  relPath?: string;
  clip?: MascotClipPayload | null;
}

export interface SpotlightQuoteSeed {
  title: string;
  text: string;
  url?: string;
}

export const MASCOT_BOT_TEMPLATE = {
  key: "mascot-assistant",
  name: "桌宠助理",
  mode: "persistent" as const,
  recipe: "作为桌面常驻随手聊助理，承接主人随时发来的灵感、剪藏引用、截图和临时问答；需要跟进的事项梳理清晰、保持上下文连贯，避免把零散对话塞进具体项目列表。",
};

export const MASCOT_PREFERRED_BOT_NAMES = new Set(["桌宠助理", "小桌宠助理", "小桌宠"]);
export const MASTER_ASSISTANT_BOT_ID = "master-assistant";
export const MASTER_ASSISTANT_BOT_NAME = "总控助理";

export interface MascotBotCandidate {
  key: string;
  isLocal?: boolean;
  bot: {
    botId: string;
    name: string;
    mode?: string;
    enabled?: boolean;
    isProjectAssistant?: boolean;
  };
}

export function sanitizeBoundBotKey(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || /[\0\r\n]/.test(trimmed)) return undefined;
  const sep = trimmed.indexOf(":");
  if (sep <= 0 || sep >= trimmed.length - 1) return undefined;
  return trimmed;
}

export function parseBoundBotKey(raw: unknown): { nodeId: string; botId: string } | undefined {
  const clean = sanitizeBoundBotKey(raw);
  if (!clean) return undefined;
  const sep = clean.indexOf(":");
  return { nodeId: clean.slice(0, sep), botId: clean.slice(sep + 1) };
}

export function pickMascotBoundBot<T extends MascotBotCandidate>(
  bots: readonly T[],
  boundBotKey?: string,
): T | undefined {
  const cleanKey = sanitizeBoundBotKey(boundBotKey);
  if (cleanKey) {
    // Explicit binding: only resolve the exact bound bot; never jump to another bot or node.
    return bots.find((b) => b.key === cleanKey);
  }
  if (!bots.length) return undefined;
  const byLocal = (list: T[]) =>
    list.find((b) => b.bot.enabled !== false && b.isLocal) ??
    list.find((b) => b.bot.enabled !== false) ??
    list.find((b) => b.isLocal) ??
    list[0];

  const mascotNamed = bots.filter((b) => MASCOT_PREFERRED_BOT_NAMES.has(b.bot.name.trim()));
  if (mascotNamed.length) return byLocal(mascotNamed);

  const masters = bots.filter(
    (b) => b.bot.botId === MASTER_ASSISTANT_BOT_ID || b.bot.name.trim() === MASTER_ASSISTANT_BOT_NAME,
  );
  if (masters.length) return byLocal(masters);

  const generalPersistent = bots.filter(
    (b) => b.bot.mode === "persistent" && !b.bot.isProjectAssistant,
  );
  if (generalPersistent.length) return byLocal(generalPersistent);

  const persistent = bots.filter((b) => b.bot.mode === "persistent");
  if (persistent.length) return byLocal(persistent);

  return byLocal([...bots]);
}

export const MASCOT_FORMS: readonly MascotForm[] = ["ink", "hood", "hover", "bat"] as const;

export const MASCOT_FORM_LABELS: Record<MascotForm, string> = {
  ink: "墨水",
  hood: "兜帽",
  hover: "滑板",
  bat: "小蝠",
};

export const MASCOT_MIN_SCALE = 0.5;
export const MASCOT_MAX_SCALE = 2.0;
export const MASCOT_MIN_WINDOW_PX = 64;
export const MASCOT_MAX_WINDOW_PX = 240;

export const DEFAULT_MASCOT_STATE: MascotState = {
  enabled: true,
  form: "ink",
  sizeScale: 1.0,
  autoMorphMinutes: 30,
  behaviorMode: "patrol",
  hideWhenQuiet: false,
  anchorZone: "screen-right",
  anchorRatio: 0.78,
};

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function sanitizeMascotState(raw: unknown): MascotState {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_MASCOT_STATE };
  const obj = raw as Record<string, unknown>;
  const form = MASCOT_FORMS.includes(obj.form as MascotForm)
    ? (obj.form as MascotForm)
    : DEFAULT_MASCOT_STATE.form;
  const autoMorphRaw = Number(obj.autoMorphMinutes);
  const autoMorphMinutes: MascotAutoMorphMinutes =
    autoMorphRaw === 0 || autoMorphRaw === 15 || autoMorphRaw === 30 || autoMorphRaw === 60
      ? autoMorphRaw
      : DEFAULT_MASCOT_STATE.autoMorphMinutes;
  const behaviorMode: MascotBehaviorMode =
    obj.behaviorMode === "quiet" || obj.behaviorMode === "patrol"
      ? obj.behaviorMode
      : DEFAULT_MASCOT_STATE.behaviorMode;
  const validZones: readonly MascotAnchorZone[] = [
    "free",
    "screen-left",
    "screen-right",
    "screen-top",
    "screen-bottom",
    "syn-top",
    "syn-left",
    "syn-right",
    "syn-bottom",
    "syn-top-out",
    "syn-left-out",
    "syn-right-out",
    "syn-bottom-out",
  ];
  const anchorZone = validZones.includes(obj.anchorZone as MascotAnchorZone)
    ? (obj.anchorZone as MascotAnchorZone)
    : DEFAULT_MASCOT_STATE.anchorZone;
  const freeX =
    typeof obj.freeX === "number" && Number.isFinite(obj.freeX)
      ? Number(clamp(obj.freeX, 0, 1).toFixed(4))
      : undefined;
  const freeY =
    typeof obj.freeY === "number" && Number.isFinite(obj.freeY)
      ? Number(clamp(obj.freeY, 0, 1).toFixed(4))
      : undefined;
  const boundBotKey = sanitizeBoundBotKey(obj.boundBotKey);
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : DEFAULT_MASCOT_STATE.enabled,
    form,
    sizeScale: Number(
      clamp(
        typeof obj.sizeScale === "number" ? obj.sizeScale : DEFAULT_MASCOT_STATE.sizeScale,
        MASCOT_MIN_SCALE,
        MASCOT_MAX_SCALE,
      ).toFixed(2),
    ),
    autoMorphMinutes,
    behaviorMode,
    hideWhenQuiet:
      typeof obj.hideWhenQuiet === "boolean"
        ? obj.hideWhenQuiet
        : DEFAULT_MASCOT_STATE.hideWhenQuiet,
    anchorZone,
    anchorRatio: Number(
      clamp(
        typeof obj.anchorRatio === "number" ? obj.anchorRatio : DEFAULT_MASCOT_STATE.anchorRatio,
        0.04,
        0.96,
      ).toFixed(4),
    ),
    ...(freeX !== undefined ? { freeX } : {}),
    ...(freeY !== undefined ? { freeY } : {}),
    ...(boundBotKey !== undefined ? { boundBotKey } : {}),
  };
}

export function nextMascotForm(current: MascotForm): MascotForm {
  const idx = MASCOT_FORMS.indexOf(current);
  return MASCOT_FORMS[(idx + 1) % MASCOT_FORMS.length] ?? "ink";
}

export function isSynZone(zone: MascotAnchorZone): boolean {
  return zone.startsWith("syn-");
}

/**
 * Compute proportional square window size based on the active screen workArea
 * (and gently referencing Syn main window height when anchored to Syn),
 * scaled by the user's continuous slider (`0.5` ~ `2.0`).
 * Targets ~98-115px on 1080p/laptop displays and scales naturally on 2K/4K desktops.
 */
export function computeMascotWindowSize(
  workArea: MascotRect,
  synBounds: MascotRect | null,
  sizeScale: number,
  anchorZone?: MascotAnchorZone,
): number {
  const safeScreenH = Math.max(600, workArea.height || 900);
  const screenBase = safeScreenH * 0.1;
  const referenceBase =
    synBounds && anchorZone && isSynZone(anchorZone) && synBounds.height >= 400
      ? screenBase * 0.65 + synBounds.height * 0.115 * 0.35
      : screenBase;
  const clampedBase = clamp(referenceBase, 84, 148);
  const scaled = Math.round(clampedBase * clamp(sizeScale, MASCOT_MIN_SCALE, MASCOT_MAX_SCALE));
  return Math.round(clamp(scaled, MASCOT_MIN_WINDOW_PX, MASCOT_MAX_WINDOW_PX));
}

/**
 * Determine 3D roll angle (degrees, right-handed +Z out) so the mascot's feet / base
 * (ink puddle, hoverboard, bat claws, cloak hem) physically adhere flush against the
 * edge it is docked to, ALWAYS facing into the workspace when docked on screen edges
 * or inside Syn borders, and upright (0°) when placed freely on the desktop:
 *   - free / screen-bottom / syn-bottom / syn-top-out    ->   0° (feet down, standing upward)
 *   - screen-top / syn-top / syn-bottom-out              -> 180° (feet up, hanging downward)
 *   - screen-right / syn-right / syn-left-out            -> +90° (feet on +X right wall, head peeks left)
 *   - screen-left / syn-left / syn-right-out             -> -90° (feet on -X left wall, head peeks right)
 */
export function computeMascotAttachAngle(effectiveZone: MascotAnchorZone): MascotAttachAngle {
  if (effectiveZone === "screen-top" || effectiveZone === "syn-top" || effectiveZone === "syn-bottom-out") {
    return 180;
  }
  if (effectiveZone === "screen-right" || effectiveZone === "syn-right" || effectiveZone === "syn-left-out") {
    return 90;
  }
  if (effectiveZone === "screen-left" || effectiveZone === "syn-left" || effectiveZone === "syn-right-out") {
    return -90;
  }
  return 0;
}

export function attachAngleToSnapEdge(zone: MascotAnchorZone): MascotSnapEdge {
  if (zone === "free") return null;
  const angle = computeMascotAttachAngle(zone);
  if (angle === 90) return "right";
  if (angle === -90) return "left";
  if (angle === 180) return "top";
  return "bottom";
}

export function computeMascotPosition(
  workArea: MascotRect,
  synBounds: MascotRect | null,
  winSize: number,
  zone: MascotAnchorZone,
  ratio: number,
  _form: MascotForm,
  tucked: boolean,
  freeX?: number,
  freeY?: number,
): { x: number; y: number; effectiveZone: MascotAnchorZone; attachAngleDeg: MascotAttachAngle; upsideDown: boolean } {
  const r = clamp(ratio, 0.04, 0.96);
  let effectiveZone: MascotAnchorZone = zone;
  if (isSynZone(zone) && !synBounds) {
    if (zone === "syn-left" || zone === "syn-left-out") effectiveZone = "screen-left";
    else if (zone === "syn-top" || zone === "syn-top-out") effectiveZone = "screen-top";
    else if (zone === "syn-bottom" || zone === "syn-bottom-out") effectiveZone = "screen-bottom";
    else effectiveZone = "screen-right";
  }

  if (effectiveZone === "free") {
    const fx = clamp(freeX ?? 0.5, 0, 1);
    const fy = clamp(freeY ?? 0.5, 0, 1);
    const x = workArea.x + Math.round(Math.max(0, workArea.width - winSize) * fx);
    const y = workArea.y + Math.round(Math.max(0, workArea.height - winSize) * fy);
    return { x: Math.round(x), y: Math.round(y), effectiveZone: "free", attachAngleDeg: 0, upsideDown: false };
  }

  // Offset transparent outer margin past the edge so the ink puddle / hoverboard / claws
  // sit visually flush against the display bezel or Syn window border (GLB base sits at 12.0%).
  const flushInset = Math.round(winSize * 0.12);
  const tuckShift = tucked ? Math.round(winSize * 0.44) : 0;
  let x = workArea.x + workArea.width - winSize + flushInset;
  let y = workArea.y + Math.round((workArea.height - winSize) * r);

  if (effectiveZone === "screen-right") {
    x = workArea.x + workArea.width - winSize + flushInset + tuckShift;
    y = workArea.y + Math.round((workArea.height - winSize) * r);
  } else if (effectiveZone === "screen-left") {
    x = workArea.x - flushInset - tuckShift;
    y = workArea.y + Math.round((workArea.height - winSize) * r);
  } else if (effectiveZone === "screen-top") {
    x = workArea.x + Math.round((workArea.width - winSize) * r);
    y = workArea.y - flushInset - tuckShift;
  } else if (effectiveZone === "screen-bottom") {
    x = workArea.x + Math.round((workArea.width - winSize) * r);
    y = workArea.y + workArea.height - winSize + flushInset + tuckShift;
  } else if (synBounds) {
    const synTuck = tucked ? Math.round(winSize * 0.34) : 0;
    if (effectiveZone === "syn-top") {
      // Hugging inside Syn's top edge (hanging inward, 180°)
      x = synBounds.x + Math.round((synBounds.width - winSize) * r);
      y = synBounds.y - flushInset - synTuck;
    } else if (effectiveZone === "syn-bottom") {
      // Hugging inside Syn's bottom edge (standing upward, 0°)
      x = synBounds.x + Math.round((synBounds.width - winSize) * r);
      y = synBounds.y + synBounds.height - winSize + flushInset + synTuck;
    } else if (effectiveZone === "syn-left") {
      // Hugging inside Syn's left edge (peeking right, -90°)
      x = synBounds.x - flushInset - synTuck;
      y = synBounds.y + Math.round((synBounds.height - winSize) * r);
    } else if (effectiveZone === "syn-right") {
      // Hugging inside Syn's right edge (peeking left, +90°)
      x = synBounds.x + synBounds.width - winSize + flushInset + synTuck;
      y = synBounds.y + Math.round((synBounds.height - winSize) * r);
    } else if (effectiveZone === "syn-top-out") {
      // Standing ON TOP outside a floating Syn window (0°)
      x = synBounds.x + Math.round((synBounds.width - winSize) * r);
      y = synBounds.y - winSize + flushInset + synTuck;
    } else if (effectiveZone === "syn-bottom-out") {
      // Hanging BELOW outside a floating Syn window (180°)
      x = synBounds.x + Math.round((synBounds.width - winSize) * r);
      y = synBounds.y + synBounds.height - flushInset - synTuck;
    } else if (effectiveZone === "syn-left-out") {
      // Clinging OUTSIDE Syn's left edge (+90°)
      x = synBounds.x - winSize + flushInset + synTuck;
      y = synBounds.y + Math.round((synBounds.height - winSize) * r);
    } else {
      // syn-right-out: Clinging OUTSIDE Syn's right edge (-90°)
      x = synBounds.x + synBounds.width - flushInset - synTuck;
      y = synBounds.y + Math.round((synBounds.height - winSize) * r);
    }
  }

  // Keep mascot within visible workArea (allowing flush margin overhang) when not tucked.
  if (!tucked) {
    const maxOverhang = Math.max(flushInset, Math.round(winSize * 0.2));
    x = Math.round(clamp(x, workArea.x - maxOverhang, workArea.x + workArea.width - winSize + maxOverhang));
    y = Math.round(clamp(y, workArea.y - maxOverhang, workArea.y + workArea.height - winSize + maxOverhang));
  }

  const attachAngleDeg = computeMascotAttachAngle(effectiveZone);
  return { x: Math.round(x), y: Math.round(y), effectiveZone, attachAngleDeg, upsideDown: attachAngleDeg === 180 };
}

export function snapMascotToNearestEdge(
  centerX: number,
  centerY: number,
  workArea: MascotRect,
  synBounds: MascotRect | null,
  winSize = 104,
): { anchorZone: MascotAnchorZone; anchorRatio: number; freeX?: number; freeY?: number } {
  // Magnetic snap band: only snap to an edge when deliberately dragged close to it;
  // otherwise leave the mascot right where the user dropped it ("free" desktop placement).
  const snapThreshold = Math.max(44, Math.round(winSize * 0.48));
  const candidates: Array<{ zone: MascotAnchorZone; dist: number; ratio: number }> = [];

  const dScreenLeft = Math.max(0, centerX - workArea.x);
  const dScreenRight = Math.max(0, workArea.x + workArea.width - centerX);
  const dScreenTop = Math.max(0, centerY - workArea.y);
  const dScreenBottom = Math.max(0, workArea.y + workArea.height - centerY);

  if (dScreenLeft <= snapThreshold) {
    candidates.push({
      zone: "screen-left",
      dist: dScreenLeft,
      ratio: clamp((centerY - workArea.y) / Math.max(1, workArea.height), 0.04, 0.96),
    });
  }
  if (dScreenRight <= snapThreshold) {
    candidates.push({
      zone: "screen-right",
      dist: dScreenRight,
      ratio: clamp((centerY - workArea.y) / Math.max(1, workArea.height), 0.04, 0.96),
    });
  }
  if (dScreenTop <= snapThreshold) {
    candidates.push({
      zone: "screen-top",
      dist: dScreenTop,
      ratio: clamp((centerX - workArea.x) / Math.max(1, workArea.width), 0.04, 0.96),
    });
  }
  if (dScreenBottom <= snapThreshold) {
    candidates.push({
      zone: "screen-bottom",
      dist: dScreenBottom,
      ratio: clamp((centerX - workArea.x) / Math.max(1, workArea.width), 0.04, 0.96),
    });
  }

  // Only offer Syn window border snapping for borders clearly separated from the screen bezel
  // (on compact laptop screens where Syn fills the viewport, screen-* edges win cleanly with
  // guaranteed inward orientation and smooth screen-edge auto-tuck).
  if (synBounds && synBounds.width > 160 && synBounds.height > 160) {
    const distinctMargin = Math.max(76, Math.round(winSize * 0.85));
    const synSnap = Math.max(36, Math.round(winSize * 0.4));
    const inHorizSpan = centerX >= synBounds.x - 24 && centerX <= synBounds.x + synBounds.width + 24;
    const inVertSpan = centerY >= synBounds.y - 24 && centerY <= synBounds.y + synBounds.height + 24;
    const synRight = synBounds.x + synBounds.width;
    const synBottom = synBounds.y + synBounds.height;

    if (inHorizSpan) {
      const spaceAbove = synBounds.y - workArea.y;
      if (spaceAbove >= distinctMargin) {
        const dy = centerY - synBounds.y;
        if (Math.abs(dy) <= synSnap) {
          candidates.push({
            zone: dy < 0 ? "syn-top-out" : "syn-top",
            dist: Math.abs(dy) + 4,
            ratio: clamp((centerX - synBounds.x) / synBounds.width, 0.06, 0.94),
          });
        }
      }
      const spaceBelow = workArea.y + workArea.height - synBottom;
      if (spaceBelow >= distinctMargin) {
        const dy = centerY - synBottom;
        if (Math.abs(dy) <= synSnap) {
          candidates.push({
            zone: dy > 0 ? "syn-bottom-out" : "syn-bottom",
            dist: Math.abs(dy) + 4,
            ratio: clamp((centerX - synBounds.x) / synBounds.width, 0.06, 0.94),
          });
        }
      }
    }

    if (inVertSpan) {
      const spaceLeft = synBounds.x - workArea.x;
      if (spaceLeft >= distinctMargin) {
        const dx = centerX - synBounds.x;
        if (Math.abs(dx) <= synSnap) {
          candidates.push({
            zone: dx < 0 ? "syn-left-out" : "syn-left",
            dist: Math.abs(dx) + 4,
            ratio: clamp((centerY - synBounds.y) / synBounds.height, 0.06, 0.94),
          });
        }
      }
      const spaceRight = workArea.x + workArea.width - synRight;
      if (spaceRight >= distinctMargin) {
        const dx = centerX - synRight;
        if (Math.abs(dx) <= synSnap) {
          candidates.push({
            zone: dx > 0 ? "syn-right-out" : "syn-right",
            dist: Math.abs(dx) + 4,
            ratio: clamp((centerY - synBounds.y) / synBounds.height, 0.06, 0.94),
          });
        }
      }
    }
  }

  if (candidates.length === 0) {
    const spanW = Math.max(1, workArea.width - winSize);
    const spanH = Math.max(1, workArea.height - winSize);
    const fx = clamp((centerX - winSize / 2 - workArea.x) / spanW, 0, 1);
    const fy = clamp((centerY - winSize / 2 - workArea.y) / spanH, 0, 1);
    return {
      anchorZone: "free",
      anchorRatio: 0.5,
      freeX: Number(fx.toFixed(4)),
      freeY: Number(fy.toFixed(4)),
    };
  }

  candidates.sort((a, b) => a.dist - b.dist);
  const best = candidates[0]!;
  return { anchorZone: best.zone, anchorRatio: Number(best.ratio.toFixed(4)) };
}

/**
 * Tight opaque inner core strictly inside the ceramic head silhouette for each form
 * across all 4 edge-attachment rotations (0°, +90°, -90°, 180°).
 * Zero transparent pixels live inside this box, so Windows drag-and-drop fallback
 * never blocks clicks on transparent pixels around the mascot.
 */
export function isPointInMascotCoreHitBox(
  cursorX: number,
  cursorY: number,
  bounds: MascotRect,
  form: MascotForm = "ink",
  attachAngleDeg: MascotAttachAngle | boolean = 0,
): boolean {
  if (bounds.width <= 0 || bounds.height <= 0) return false;
  const angle: MascotAttachAngle =
    typeof attachAngleDeg === "boolean" ? (attachAngleDeg ? 180 : 0) : attachAngleDeg;
  const dx = (cursorX - bounds.x) / bounds.width - 0.5;
  const dy = (cursorY - bounds.y) / bounds.height - 0.5;
  // Screen coords have +Y down, so Three.js +Z CCW rotation (+90°) rotates visually CCW on screen:
  // inverse-rotate (dx, dy) back into upright (0°) local model space.
  let lx = dx;
  let ly = dy;
  if (angle === 180) {
    lx = -dx;
    ly = -dy;
  } else if (angle === 90) {
    lx = -dy;
    ly = dx;
  } else if (angle === -90) {
    lx = dy;
    ly = -dx;
  }
  const rx = lx + 0.5;
  const ry = ly + 0.5;
  if (form === "hood") return rx >= 0.4 && rx <= 0.6 && ry >= 0.35 && ry <= 0.49;
  if (form === "hover") return rx >= 0.4 && rx <= 0.6 && ry >= 0.53 && ry <= 0.67;
  if (form === "bat") return rx >= 0.41 && rx <= 0.59 && ry >= 0.68 && ry <= 0.8;
  return rx >= 0.39 && rx <= 0.61 && ry >= 0.5 && ry <= 0.65;
}

export function computeMenuBounds(
  mascotBounds: MascotRect,
  workArea: MascotRect,
  menuWidth: number,
  menuHeight: number,
): MascotRect {
  const gap = 8;
  const mascotCenterX = mascotBounds.x + mascotBounds.width / 2;
  const screenCenterX = workArea.x + workArea.width / 2;
  const preferLeft = mascotCenterX > screenCenterX;
  let x = preferLeft
    ? mascotBounds.x - menuWidth - gap
    : mascotBounds.x + mascotBounds.width + gap;
  if (x < workArea.x + 8) x = mascotBounds.x + mascotBounds.width + gap;
  if (x + menuWidth > workArea.x + workArea.width - 8) {
    x = mascotBounds.x - menuWidth - gap;
  }
  x = clamp(x, workArea.x + 8, Math.max(workArea.x + 8, workArea.x + workArea.width - menuWidth - 8));

  let y = mascotBounds.y + Math.round((mascotBounds.height - menuHeight) / 2);
  y = clamp(y, workArea.y + 8, Math.max(workArea.y + 8, workArea.y + workArea.height - menuHeight - 8));

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(menuWidth),
    height: Math.round(menuHeight),
  };
}

export function extractHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const directMatch = trimmed.match(/^https?:\/\/[^\s<>"]+$/i);
  if (directMatch) {
    try {
      const parsed = new URL(directMatch[0]);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password) {
        return parsed.toString();
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function parseClipTextOrUrl(
  rawText: string,
  rawUriList = "",
  rawTitle = "",
  source: MascotClipPayload["source"] = "clipboard",
): MascotClipPayload | null {
  const uriLines = rawUriList
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  const uriFromList = uriLines.map(extractHttpUrl).find((u): u is string => Boolean(u));
  const cleanText = rawText.trim();
  const cleanTitle = rawTitle.trim().slice(0, 200);
  const directUrl = uriFromList ?? extractHttpUrl(cleanText);

  if (directUrl && (!cleanText || cleanText === directUrl || cleanText === uriLines[0])) {
    return {
      kind: "url",
      url: directUrl,
      text: cleanTitle || directUrl,
      ...(cleanTitle ? { title: cleanTitle } : {}),
      source,
    };
  }
  if (!cleanText && !directUrl) return null;
  return {
    kind: directUrl ? "url" : "text",
    text: cleanText.slice(0, 20_000),
    ...(directUrl ? { url: directUrl } : {}),
    ...(cleanTitle ? { title: cleanTitle } : {}),
    source,
  };
}

export function clipInboxRelPath(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  return `剪藏收件箱/${year}-${month}.md`;
}

function escapeMarkdownLabel(raw: string): string {
  return raw.replace(/[\r\n]+/g, " ").replace(/[[\]\\]/g, "\\$&").trim();
}

function escapeMarkdownUrl(raw: string): string {
  return raw.trim().replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/\s/g, "%20");
}

export function formatClipMarkdownEntry(payload: MascotClipPayload, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const title = payload.title?.trim();
  const url = payload.url?.trim();
  const body = payload.text.trim();

  if (payload.kind === "url" && url) {
    const label = escapeMarkdownLabel(title || url);
    const safeUrl = escapeMarkdownUrl(url);
    const extraQuote = body && body !== url && body !== (title || url)
      ? `\n\n${body.split(/\r?\n/).map((line) => `> ${line}`).join("\n")}`
      : "";
    return `### ${stamp} · 网页链接\n\n- [${label}](${safeUrl})${extraQuote}\n`;
  }

  const headerTitle = title ? ` · ${escapeMarkdownLabel(title)}` : " · 引用摘录";
  const sourceLine = url ? `- 来源：[${escapeMarkdownLabel(title || url)}](${escapeMarkdownUrl(url)})\n\n` : "";
  const quoted = body
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
  return `### ${stamp}${headerTitle}\n\n${sourceLine}${quoted}\n`;
}
