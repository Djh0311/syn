import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MASCOT_STATE,
  clipInboxRelPath,
  computeMascotAttachAngle,
  computeMascotPosition,
  computeMascotWindowSize,
  computeMenuBounds,
  formatClipMarkdownEntry,
  isPointInMascotCoreHitBox,
  nextMascotForm,
  parseClipTextOrUrl,
  sanitizeMascotState,
  snapMascotToNearestEdge,
} from "../src/shared/contracts/mascot";
import {
  captureActiveBrowserUrl,
  parseMacActiveTabOutput,
  readMascotState,
  saveClipToLocalKb,
  saveMascotState,
} from "../src/main/mascotCapture";
import { trayMenu } from "../src/shared/contracts/tray";

describe("mascot contracts & proportional geometry", () => {
  const laptopArea = { x: 0, y: 25, width: 1440, height: 875 };
  const desktopArea = { x: 0, y: 0, width: 2560, height: 1400 };
  const synWin = { x: 300, y: 120, width: 1200, height: 800 };

  it("scales proportionally across laptop vs desktop displays and clamps slider", () => {
    const laptopPx = computeMascotWindowSize(laptopArea, null, 1.0, "screen-right");
    const desktopPx = computeMascotWindowSize(desktopArea, null, 1.0, "screen-right");
    expect(laptopPx).toBeGreaterThanOrEqual(84);
    expect(laptopPx).toBeLessThanOrEqual(115);
    expect(desktopPx).toBeGreaterThan(laptopPx);
    expect(computeMascotWindowSize(laptopArea, null, 0.2, "screen-right")).toBeGreaterThanOrEqual(64);
    expect(computeMascotWindowSize(desktopArea, null, 3.0, "screen-right")).toBeLessThanOrEqual(240);

    const small = computeMascotWindowSize(laptopArea, synWin, 0.7, "syn-right");
    const large = computeMascotWindowSize(laptopArea, synWin, 1.5, "syn-right");
    expect(large).toBeGreaterThan(small);
  });

  it("snaps smartly to screen edges, inward/outward Syn edges, or stays free anywhere on desktop", () => {
    // 1. Open desktop middle (> snapThreshold from all edges) -> free placement right where dropped!
    const middleDrop = snapMascotToNearestEdge(900, 500, desktopArea, synWin, 120);
    expect(middleDrop.anchorZone).toBe("free");
    expect(middleDrop.freeX).toBeGreaterThan(0.2);
    expect(middleDrop.freeY).toBeGreaterThan(0.2);
    const freePos = computeMascotPosition(
      desktopArea,
      synWin,
      120,
      "free",
      0.5,
      "ink",
      false,
      middleDrop.freeX,
      middleDrop.freeY,
    );
    expect(freePos.attachAngleDeg).toBe(0);
    expect(freePos.effectiveZone).toBe("free");
    expect(Math.abs(freePos.x + 60 - 900)).toBeLessThanOrEqual(3);
    expect(Math.abs(freePos.y + 60 - 500)).toBeLessThanOrEqual(3);

    // 2. Compact Mac laptop where Syn nearly fills the screen -> screen-* always wins inward (never flipped!)
    const fullSyn = { x: 0, y: 25, width: 1440, height: 875 };
    expect(snapMascotToNearestEdge(1425, 450, laptopArea, fullSyn, 104).anchorZone).toBe("screen-right");
    expect(snapMascotToNearestEdge(18, 450, laptopArea, fullSyn, 104).anchorZone).toBe("screen-left");
    expect(snapMascotToNearestEdge(720, 40, laptopArea, fullSyn, 104).anchorZone).toBe("screen-top");
    expect(snapMascotToNearestEdge(720, 885, laptopArea, fullSyn, 104).anchorZone).toBe("screen-bottom");

    // 3. Large 2K desktop with floating Syn window: outside vs inside Syn border picks matching side!
    const aboveSynTop = snapMascotToNearestEdge(750, 105, desktopArea, synWin, 120);
    expect(aboveSynTop.anchorZone).toBe("syn-top-out");
    expect(computeMascotAttachAngle("syn-top-out")).toBe(0);

    const insideSynTop = snapMascotToNearestEdge(750, 136, desktopArea, synWin, 120);
    expect(insideSynTop.anchorZone).toBe("syn-top");
    expect(computeMascotAttachAngle("syn-top")).toBe(180);

    const nearScreenRight = snapMascotToNearestEdge(2540, 700, desktopArea, synWin, 120);
    expect(nearScreenRight.anchorZone).toBe("screen-right");

    // 4-direction flush edge attachment angles (feet/base ALWAYS stick to docked border)
    expect(computeMascotAttachAngle("free")).toBe(0);
    expect(computeMascotAttachAngle("screen-bottom")).toBe(0);
    expect(computeMascotAttachAngle("syn-bottom")).toBe(0);
    expect(computeMascotAttachAngle("syn-top-out")).toBe(0);
    expect(computeMascotAttachAngle("screen-top")).toBe(180);
    expect(computeMascotAttachAngle("syn-top")).toBe(180);
    expect(computeMascotAttachAngle("syn-bottom-out")).toBe(180);
    expect(computeMascotAttachAngle("screen-right")).toBe(90);
    expect(computeMascotAttachAngle("syn-right")).toBe(90);
    expect(computeMascotAttachAngle("syn-left-out")).toBe(90);
    expect(computeMascotAttachAngle("screen-left")).toBe(-90);
    expect(computeMascotAttachAngle("syn-left")).toBe(-90);
    expect(computeMascotAttachAngle("syn-right-out")).toBe(-90);

    const synTop = computeMascotPosition(desktopArea, synWin, 120, "syn-top", 0.5, "bat", false);
    expect(synTop.attachAngleDeg).toBe(180);
    expect(synTop.upsideDown).toBe(true);
    expect(synTop.effectiveZone).toBe("syn-top");

    const synBottom = computeMascotPosition(desktopArea, synWin, 120, "syn-bottom", 0.5, "ink", false);
    expect(synBottom.attachAngleDeg).toBe(0);
    expect(synBottom.upsideDown).toBe(false);

    // When Syn main window hides/minimizes (synBounds = null), mascot smoothly falls back to screen edge.
    const fallback = computeMascotPosition(desktopArea, null, 120, "syn-right", 0.5, "ink", false);
    expect(fallback.effectiveZone).toBe("screen-right");
    expect(fallback.attachAngleDeg).toBe(90);
    expect(fallback.x).toBeGreaterThan(desktopArea.width - 140);

    // Quiet auto-tuck slides partially off-edge compared to normal docked position.
    const untucked = computeMascotPosition(desktopArea, null, 120, "screen-right", 0.5, "ink", false);
    const tucked = computeMascotPosition(desktopArea, null, 120, "screen-right", 0.5, "ink", true);
    expect(tucked.x).toBeGreaterThan(untucked.x);
  });

  it("keeps outer transparent corners and upper air gap outside opaque ceramic-head core hit box in all 4 rotations", () => {
    const box = { x: 1000, y: 400, width: 120, height: 120 };
    // Upright (0°) center ceramic head is inside core for each form
    expect(isPointInMascotCoreHitBox(1060, 469, box, "ink", 0)).toBe(true);
    expect(isPointInMascotCoreHitBox(1060, 450, box, "hood", 0)).toBe(true);
    expect(isPointInMascotCoreHitBox(1060, 472, box, "hover", 0)).toBe(true);
    expect(isPointInMascotCoreHitBox(1060, 489, box, "bat", 0)).toBe(true);
    // 180° ceiling attachment flips vertical core cleanly
    expect(isPointInMascotCoreHitBox(1060, 431, box, "bat", 180)).toBe(true);
    // +90° right-wall attachment rotates head right-of-center (since head ry=0.575 > 0.5 -> ly=+0.075 -> dx=+0.075)
    expect(isPointInMascotCoreHitBox(1069, 460, box, "ink", 90)).toBe(true);
    // -90° left-wall attachment rotates head symmetrically to left side
    expect(isPointInMascotCoreHitBox(1051, 460, box, "ink", -90)).toBe(true);
    // Regression: empty upper air above head must stay click-through
    expect(isPointInMascotCoreHitBox(1042, 436, box, "ink", 0)).toBe(false);
    // All 4 transparent corners stay strictly outside core (click-through preserved)
    expect(isPointInMascotCoreHitBox(1005, 405, box, "ink", 0)).toBe(false);
    expect(isPointInMascotCoreHitBox(1115, 405, box, "ink", 0)).toBe(false);
    expect(isPointInMascotCoreHitBox(1005, 515, box, "ink", 0)).toBe(false);
    expect(isPointInMascotCoreHitBox(1115, 515, box, "ink", 0)).toBe(false);
  });

  it("places compact toggleable popover menu inside workArea without clipping", () => {
    const rightPet = { x: 1330, y: 780, width: 104, height: 104 };
    const rightMenu = computeMenuBounds(rightPet, laptopArea, 184, 142);
    expect(rightMenu.x).toBeLessThan(rightPet.x);
    expect(rightMenu.x).toBeGreaterThanOrEqual(laptopArea.x + 8);
    expect(rightMenu.y + rightMenu.height).toBeLessThanOrEqual(laptopArea.y + laptopArea.height - 8);

    const leftPet = { x: 6, y: 30, width: 104, height: 104 };
    const leftMenu = computeMenuBounds(leftPet, laptopArea, 184, 142);
    expect(leftMenu.x).toBeGreaterThanOrEqual(leftPet.x + leftPet.width);
    expect(leftMenu.y).toBeGreaterThanOrEqual(laptopArea.y + 8);
  });

  it("sanitizes state and cycles all 4 forms", () => {
    expect(sanitizeMascotState(null)).toEqual(DEFAULT_MASCOT_STATE);
    const bad = sanitizeMascotState({
      enabled: false,
      form: "invalid",
      sizeScale: 99,
      autoMorphMinutes: 999,
      behaviorMode: "bogus",
      hideWhenQuiet: true,
      anchorZone: "unknown",
      anchorRatio: -5,
    });
    expect(bad.enabled).toBe(false);
    expect(bad.form).toBe("ink");
    expect(bad.sizeScale).toBe(2.0);
    expect(bad.autoMorphMinutes).toBe(30);
    expect(bad.behaviorMode).toBe("patrol");
    expect(bad.hideWhenQuiet).toBe(true);
    expect(bad.anchorZone).toBe("screen-right");
    expect(bad.anchorRatio).toBe(0.04);

    expect(nextMascotForm("ink")).toBe("hood");
    expect(nextMascotForm("hood")).toBe("hover");
    expect(nextMascotForm("hover")).toBe("bat");
    expect(nextMascotForm("bat")).toBe("ink");
  });
});

describe("mascot clip capture, formatting, KB save, and persistence", () => {
  it("parses dropped URLs, text quotes, and macOS AppleScript browser tab output", () => {
    const urlClip = parseClipTextOrUrl("https://example.com/post?a=1", "", "Example Post", "drop");
    expect(urlClip).toEqual({
      kind: "url",
      url: "https://example.com/post?a=1",
      text: "Example Post",
      title: "Example Post",
      source: "drop",
    });

    const textClip = parseClipTextOrUrl("  这是一段值得保存的摘录文字  ", "", "", "clipboard");
    expect(textClip).toEqual({
      kind: "text",
      text: "这是一段值得保存的摘录文字",
      source: "clipboard",
    });

    expect(parseClipTextOrUrl("   ", "", "", "clipboard")).toBeNull();
    expect(parseMacActiveTabOutput("https://syn.example/docs\nSyn Docs\n")).toEqual({
      kind: "url",
      url: "https://syn.example/docs",
      text: "Syn Docs",
      title: "Syn Docs",
      source: "browser",
    });
    expect(parseMacActiveTabOutput("not-a-url\nTitle")).toBeNull();
  });

  it("formats monthly inbox paths and Markdown entries cleanly", () => {
    const fixedDate = new Date(2026, 11, 11, 23, 45);
    expect(clipInboxRelPath(fixedDate)).toBe("剪藏收件箱/2026-12.md");

    const urlMd = formatClipMarkdownEntry(
      {
        kind: "url",
        url: "https://en.wikipedia.org/wiki/Synapse_(disambiguation)",
        title: "示例 [页面]",
        text: "示例 [页面]",
        source: "browser",
      },
      fixedDate,
    );
    expect(urlMd).toContain("### 2026-12-11 23:45 · 网页链接");
    expect(urlMd).toContain("- [示例 \\[页面\\]](https://en.wikipedia.org/wiki/Synapse_%28disambiguation%29)");

    const quoteMd = formatClipMarkdownEntry(
      { kind: "text", text: "第一行\n第二行", source: "clipboard" },
      fixedDate,
    );
    expect(quoteMd).toContain("### 2026-12-11 23:45 · 引用摘录");
    expect(quoteMd).toContain("> 第一行\n> 第二行");
  });

  it("skips AppleScript on Windows and parses stdout on macOS", async () => {
    const runner = vi.fn().mockResolvedValue({ stdout: "https://example.com/a\nPage A\n" });
    expect(await captureActiveBrowserUrl("win32", runner)).toBeNull();
    expect(runner).not.toHaveBeenCalled();

    const mac = await captureActiveBrowserUrl("darwin", runner);
    expect(mac?.url).toBe("https://example.com/a");
    expect(mac?.title).toBe("Page A");
  });

  it("posts clips directly to POST /api/kb/clip-append as a pure OS shell", async () => {
    const fixedDate = new Date(2026, 11, 11, 23, 50);

    // Case 1: text clip with Bearer token
    const calls1: Array<{ url: string; method?: string; auth?: string | null; body: Record<string, unknown> }> = [];
    const fetchOk = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls1.push({
        url: String(url),
        method: init?.method,
        auth: headers.get("authorization"),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true, relPath: "剪藏收件箱/2026-12.md" }), { status: 200 });
    }) as unknown as typeof fetch;

    const res1 = await saveClipToLocalKb({
      origin: "http://127.0.0.1:18940",
      fetchFn: fetchOk,
      getToken: async () => "tok-1",
      payload: { kind: "text", text: "新摘录内容", source: "drop" },
      now: fixedDate,
    });
    expect(res1.ok).toBe(true);
    expect(res1.relPath).toBe("剪藏收件箱/2026-12.md");
    expect(calls1).toHaveLength(1);
    expect(calls1[0]?.url).toBe("http://127.0.0.1:18940/api/kb/clip-append");
    expect(calls1[0]?.method).toBe("POST");
    expect(calls1[0]?.auth).toBe("Bearer tok-1");
    expect(calls1[0]?.body).toMatchObject({
      kind: "text",
      text: "新摘录内容",
      source: "drop",
      date: fixedDate.toISOString(),
    });

    // Case 2: URL clip without token & error handling
    const calls2: Array<Record<string, unknown>> = [];
    const fetchUrl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls2.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true, relPath: "剪藏收件箱/2026-12.md" }), { status: 200 });
    }) as unknown as typeof fetch;

    const res2 = await saveClipToLocalKb({
      origin: "http://127.0.0.1:18940",
      fetchFn: fetchUrl,
      getToken: async () => undefined,
      payload: { kind: "url", url: "https://example.org", title: "Example Org", text: "Example Org" },
      now: fixedDate,
    });
    expect(res2.ok).toBe(true);
    expect(calls2).toHaveLength(1);
    expect(calls2[0]).toMatchObject({
      kind: "url",
      url: "https://example.org",
      title: "Example Org",
    });

    // Case 3: HTTP error returns clean failure result
    const fetchErr = vi.fn(async () => new Response("Conflict", { status: 409 })) as unknown as typeof fetch;
    const resErr = await saveClipToLocalKb({
      origin: "http://127.0.0.1:18940",
      fetchFn: fetchErr,
      getToken: async () => undefined,
      payload: { kind: "text", text: "摘录" },
      now: fixedDate,
    });
    expect(resErr.ok).toBe(false);
    expect(resErr.message).toContain("写入知识库失败");
  });

  it("persists mascot-state.json atomically and recovers from corrupt JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "syn-mascot-test-"));
    try {
      expect(readMascotState(dir)).toEqual(DEFAULT_MASCOT_STATE);
      saveMascotState(dir, {
        ...DEFAULT_MASCOT_STATE,
        form: "bat",
        sizeScale: 1.35,
        hideWhenQuiet: true,
        behaviorMode: "quiet",
      });
      const loaded = readMascotState(dir);
      expect(loaded.form).toBe("bat");
      expect(loaded.sizeScale).toBe(1.35);
      expect(loaded.hideWhenQuiet).toBe(true);
      expect(loaded.behaviorMode).toBe("quiet");

      writeFileSync(join(dir, "mascot-state.json"), "{corrupt json", "utf8");
      expect(readMascotState(dir)).toEqual(DEFAULT_MASCOT_STATE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves backwards compatibility in trayMenu and adds optional mascot toggle", () => {
    const baseActions = {
      open: () => {},
      spotlight: () => {},
      release: () => {},
      quit: () => {},
      locate: () => {},
    };
    const withoutMascot = trayMenu([], baseActions);
    expect(withoutMascot.some((i) => i.label.includes("桌宠"))).toBe(false);

    const withMascot = trayMenu([], { ...baseActions, mascot: () => {}, mascotVisible: true });
    expect(withMascot.some((i) => i.label === "隐藏桌面小桌宠")).toBe(true);
  });
});
