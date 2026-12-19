import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window as HappyWindow } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { BrowserControlRelay } from "../../kernel/browser/browserRelay";
import { BrowserDomBrain, computeSnapshotDiff, type RawDomCapture } from "./domBrain";
import {
  BrowserEngineManager,
  type BrowserViewAdapter,
  type HostWindowAdapter,
} from "./browserManager";
import { registerBrowserIpcHandlers } from "./browserIpc";
import {
  importCookiesForSpace,
  parsePastedCookies,
  readCookieAuditLog,
  startCookieBridgeServer,
  type CookieSetDetails,
} from "./cookieImporter";
import {
  BrowserWsClient,
  serializeBoundedWsResponse,
  serializeBoundedWsStateFrame,
  type BrowserRelaySocket,
} from "./browserWsClient";
import { DEFAULT_BROWSER_SPACES, validateBrowserActRequest, type BrowserPanelState } from "../../shared/contracts/browser";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "syn-browser-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

interface MockDebuggerController {
  isAttached: () => boolean;
  attach: () => void;
  detach: () => void;
  sendCommand: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
  on: (ev: string, fn: (...args: unknown[]) => void) => void;
  removeListener: (ev: string, fn: (...args: unknown[]) => void) => void;
  __emitMessage: (method: string, params?: Record<string, unknown>) => void;
}

function createMockHarness() {
  const attachedViews = new Set<unknown>();
  const viewVisibility = new Map<string, boolean>();
  const addChildCalls: Array<{ view: unknown; index?: number }> = [];
  const capturesBySpace = new Map<string, RawDomCapture>();
  const executedScripts: string[] = [];
  const clearedPartitions: string[] = [];
  const stateUpdates: string[] = [];
  const cdpCommands: Array<{ spaceId: string; method: string; params?: Record<string, unknown> }> = [];
  const detachCounts = new Map<string, number>();
  const mousePressedBySpace = new Map<string, number>();
  const debuggersBySpace = new Map<string, MockDebuggerController>();

  const mainWindow: HostWindowAdapter = {
    isDestroyed: () => false,
    on: () => {},
    webContents: { send: () => {} },
    contentView: {
      addChildView: (view, index?: number) => {
        attachedViews.add(view);
        addChildCalls.push({ view, index });
      },
      removeChildView: (view) => attachedViews.delete(view),
    },
  };

  const createView = (space: { spaceId: string }): BrowserViewAdapter => {
    let currentUrl = "about:blank";
    let currentTitle = space.spaceId;
    let loading = false;
    let stopCount = 0;
    let dbgAttached = false;
    let lastTypedText = "";
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const dbgListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const emitEvent = (event: string, ...args: unknown[]) => {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    };

    const mockDebugger: MockDebuggerController = {
      isAttached: () => dbgAttached,
      attach: () => {
        dbgAttached = true;
      },
      detach: () => {
        dbgAttached = false;
        detachCounts.set(space.spaceId, (detachCounts.get(space.spaceId) ?? 0) + 1);
      },
      sendCommand: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
        cdpCommands.push({ spaceId: space.spaceId, method, params });
        if (method === "Input.dispatchMouseEvent" && params?.type === "mousePressed") {
          mousePressedBySpace.set(space.spaceId, (mousePressedBySpace.get(space.spaceId) ?? 0) + 1);
        }
        if (method === "Input.insertText" && typeof params?.text === "string") {
          lastTypedText = params.text;
        }
        return {} as T;
      },
      on: (ev: string, fn: (...args: unknown[]) => void) => {
        const arr = dbgListeners.get(ev) ?? [];
        arr.push(fn);
        dbgListeners.set(ev, arr);
      },
      removeListener: (ev: string, fn: (...args: unknown[]) => void) => {
        const arr = dbgListeners.get(ev);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      __emitMessage: (method: string, params?: Record<string, unknown>) => {
        for (const fn of dbgListeners.get("message") ?? []) fn({}, method, params);
      },
    };
    debuggersBySpace.set(space.spaceId, mockDebugger);

    return {
      setBounds: () => {},
      setVisible: (visible: boolean) => {
        viewVisibility.set(space.spaceId, visible);
      },
      webContents: {
        debugger: mockDebugger,
        loadURL: async (url: string) => {
          currentUrl = url;
          const cap = capturesBySpace.get(space.spaceId);
          if (cap) cap.url = url;
        },
        getURL: () => currentUrl,
        getTitle: () => currentTitle,
        isLoading: () => loading,
        canGoBack: () => false,
        canGoForward: () => false,
        goBack: () => {},
        goForward: () => {},
        reload: () => {},
        stop: () => {
          stopCount += 1;
          loading = false;
          emitEvent("did-stop-loading");
        },
        on: (event: string, listener: (...args: unknown[]) => void) => {
          const arr = listeners.get(event) ?? [];
          arr.push(listener);
          listeners.set(event, arr);
        },
        removeListener: (event: string, listener: (...args: unknown[]) => void) => {
          const arr = listeners.get(event);
          if (!arr) return;
          const idx = arr.indexOf(listener);
          if (idx >= 0) arr.splice(idx, 1);
        },
        capturePage: async () => ({
          toDataURL: () => "data:image/png;base64,ZmFrZV9zY3JlZW5zaG90",
        }),
        executeJavaScript: async <T>(code: string): Promise<T> => {
          executedScripts.push(code);
          if (code.includes("LIMIT")) {
            return (
              capturesBySpace.get(space.spaceId) ?? {
                url: currentUrl,
                title: currentTitle,
                textExcerpt: "Ready",
                elements: [],
              }
            ) as T;
          }
          if (code.includes("collectMarkers")) {
            const cap = capturesBySpace.get(space.spaceId);
            return {
              url: currentUrl,
              title: cap?.title ?? currentTitle,
              text: cap?.textExcerpt ?? "Ready",
              markers: cap?.markers ?? [],
              hasPasswordInput: Boolean(cap?.hasPasswordInput),
              hasOtpInput: Boolean(cap?.hasOtpInput),
              hasVisibleInput: Boolean(cap?.hasVisibleInput),
            } as T;
          }
          if (code.includes("installClickProbe")) {
            const cap = capturesBySpace.get(space.spaceId);
            const matched = cap?.elements.find((el) => el.ref && code.includes(JSON.stringify(el.ref))) ?? cap?.elements[0];
            return {
              found: true,
              tag: matched?.tag ?? "button",
              role: matched?.role ?? "button",
              name: matched?.name ?? "Submit",
              label: matched?.name ?? "Submit",
              contextKey: matched?.contextKey,
              inputType: matched?.inputType,
              editable: matched?.tag === "input" || matched?.tag === "textarea",
              triggersFileInput: matched?.tag === "input" && matched?.inputType === "file",
              crossOriginFrame: false,
              occluded: false,
              centerX: 50,
              centerY: 50,
              probeId: "p-mock",
            } as T;
          }
          if (code.includes("__syn_click_probe_v2__")) {
            return {
              pointerDown: 1,
              clickDelivered: 1,
              hitTargetOk: true,
              wrongTargetHit: false,
              isTrusted: true,
            } as T;
          }
          if (code.includes('"value" in el')) {
            return {
              ok: true,
              value: lastTypedText,
              sameTargetFocused: true,
              isContentEditable: false,
            } as T;
          }
          if (code.includes("visitRoots")) {
            return { found: true, text: "Ready" } as T;
          }
          return { ok: true } as T;
        },
        __emit: emitEvent,
        __setLoading: (next: boolean) => {
          loading = next;
        },
        __getStopCount: () => stopCount,
      } as BrowserViewAdapter["webContents"] & {
        __emit: (event: string, ...args: unknown[]) => void;
        __setLoading: (next: boolean) => void;
        __getStopCount: () => number;
      },
    };
  };

  return {
    attachedViews,
    viewVisibility,
    addChildCalls,
    capturesBySpace,
    executedScripts,
    clearedPartitions,
    stateUpdates,
    cdpCommands,
    detachCounts,
    mousePressedBySpace,
    debuggersBySpace,
    mainWindow,
    createView,
  };
}

describe("domBrain", () => {
  it("never leaks password input values or secrets and halts on captcha", () => {
    const brain = new BrowserDomBrain();
    const res = brain.buildInspectResult({
      spaceId: "research",
      controlMode: "ai",
      capture: {
        url: "https://github.com/login",
        title: "Sign in",
        textExcerpt: "Token sk-secret_1234567890abcdef1234567890 and document.cookie leak",
        elements: [
          {
            ref: "@1",
            role: "textbox",
            tag: "input",
            inputType: "password",
            name: "Password",
            value: "SuperSecretPassword123!",
          },
          {
            ref: "@2",
            role: "textbox",
            tag: "input",
            inputType: "text",
            name: "Username",
            value: "octocat",
          },
        ],
      },
    });

    expect(res.ok).toBe(true);
    expect(res.elements[0]?.value).toBeUndefined();
    expect(JSON.stringify(res)).not.toContain("SuperSecretPassword123!");
    expect(JSON.stringify(res)).not.toContain("sk-secret_1234567890abcdef1234567890");
    expect(res.textExcerpt).not.toContain("document.cookie");

    const captchaRes = brain.buildInspectResult({
      spaceId: "research",
      controlMode: "ai",
      capture: {
        url: "https://example.com/verify",
        title: "Security Check",
        textExcerpt: "Verify you are human",
        markers: ["cf-turnstile"],
        elements: [],
      },
    });
    expect(captchaRes.ok).toBe(false);
    expect(captchaRes.blocked).toBe(true);
    expect(captchaRes.humanRequired?.reason).toBe("captcha");
  });

  it("computes incremental snapshot diffs to save tokens", () => {
    const brain = new BrowserDomBrain();
    const first = brain.buildInspectResult({
      spaceId: "dev",
      controlMode: "ai",
      capture: {
        url: "https://github.com",
        title: "GitHub",
        textExcerpt: "Home",
        elements: [
          { ref: "@1", role: "button", tag: "button", name: "Issues" },
          { ref: "@2", role: "button", tag: "button", name: "Old Button" },
        ],
      },
    });
    const second = brain.buildInspectResult({
      spaceId: "dev",
      controlMode: "ai",
      request: { mode: "diff", sinceSnapshotId: first.snapshotId },
      capture: {
        url: "https://github.com",
        title: "GitHub",
        textExcerpt: "Home",
        elements: [
          { ref: "@1", role: "button", tag: "button", name: "Issues (3)" },
          { ref: "@3", role: "link", tag: "a", name: "Pull Requests", href: "/pulls" },
        ],
      },
    });

    expect(second.isDiff).toBe(true);
    expect(second.baseSnapshotId).toBe(first.snapshotId);
    expect(second.elements).toEqual([]);
    expect(second.added?.map((e) => e.ref)).toEqual(["@3"]);
    expect(second.changed?.map((e) => e.ref)).toEqual(["@1"]);
    expect(second.removedRefs).toEqual(["@2"]);

    const directDiff = computeSnapshotDiff(first.elements, [
      { ref: "@1", role: "button", tag: "button", name: "Issues" },
    ]);
    expect(directDiff.removedRefs).toEqual(["@2"]);
  });
});

describe("BrowserEngineManager", () => {
  it("manages 3 isolated default spaces, overlay hide with static screenshot, and human takeover", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    h.capturesBySpace.set("research", {
      url: "https://github.com/octocat",
      title: "Octocat",
      textExcerpt: "Public profile",
      elements: [{ ref: "@1", role: "button", tag: "button", name: "Follow" }],
    });

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: h.createView,
      clearPartitionStorage: async (p) => {
        h.clearedPartitions.push(p);
      },
    });

    await manager.ensureSpacesLoaded();
    const initial = manager.getState();
    expect(initial.spaces.map((s) => s.spaceId)).toEqual(
      DEFAULT_BROWSER_SPACES.map((s) => s.spaceId),
    );
    expect(initial.spaces[0]?.partition).toBe("persist:syn-space-research");

    await manager.attach({ x: 800, y: 80, width: 420, height: 700 });
    expect(h.attachedViews.size).toBe(1);
    expect(h.viewVisibility.get("research")).toBe(true);

    // 旧预期：setOverlayHidden(true) 调用 removeChildView 卸载原生视图（attachedViews.size === 0）；
    // 新预期（双端 Aura/Metal 保活，节点 1 N03）：保持底层 addChildView(view, 0) 挂载（attachedViews.size === 1）+ setVisible(false) + 静态快照顶替。
    const hiddenState = await manager.setOverlayHidden(true);
    expect(hiddenState.overlayHidden).toBe(true);
    expect(hiddenState.snapshotDataUrl).toContain("data:image/png;base64,");
    expect(h.attachedViews.size).toBe(1);
    expect(h.viewVisibility.get("research")).toBe(false);

    const restoredState = await manager.setOverlayHidden(false);
    expect(restoredState.overlayHidden).toBe(false);
    expect(restoredState.snapshotDataUrl).toBeNull();
    expect(h.attachedViews.size).toBe(1);
    expect(h.viewVisibility.get("research")).toBe(true);

    // Human takeover blocks AI act immediately and forbids overlay capture while in human/sensitive mode
    await manager.setControlMode("human");
    const sensitiveHidden = await manager.setOverlayHidden(true);
    expect(sensitiveHidden.snapshotDataUrl).toBeNull();
    await manager.setOverlayHidden(false);

    // 旧预期：setOverlayHidden(true) 不执行页面脚本（h.executedScripts.length === 0）；
    // 新预期（节点 2 B04）：首次遮挡截屏前先执行 probeDomSecurityBlock 安检脚本，而人工接管后的 blockedAct 必须 0 脚本执行。
    const scriptsBeforeBlockedAct = h.executedScripts.length;
    expect(scriptsBeforeBlockedAct).toBeGreaterThanOrEqual(1);
    const blockedAct = await manager.act({
      spaceId: "research",
      steps: [{ type: "click", ref: "@1" }],
      idempotencyKey: "k-blocked",
    });
    expect(blockedAct.ok).toBe(false);
    expect(blockedAct.humanRequired?.reason).toBe("human_takeover");
    expect(h.executedScripts.length).toBe(scriptsBeforeBlockedAct);

    // Returning control to AI allows execution and enforces strict idempotencyKey deduplication + conflict guard
    await manager.setControlMode("ai");
    // 先 inspect 建立 @1 的真实元素元信息，避免触发无快照 STALE_REF 护栏
    const preSnap = await manager.inspect({ spaceId: "research" });
    expect(preSnap.ok).toBe(true);
    const sameReq = {
      spaceId: "research",
      steps: [
        { type: "navigate" as const, url: "https://github.com/octocat" },
        { type: "click" as const, ref: "@1" },
      ],
      idempotencyKey: "idem-001",
      returnDiff: true,
    };
    const firstAct = await manager.act(sameReq);
    expect(firstAct.ok).toBe(true);
    expect(firstAct.deduplicated).toBeUndefined();
    expect(h.mousePressedBySpace.get("research")).toBe(1);
    const execCountAfterFirst = h.executedScripts.length;

    const secondAct = await manager.act(sameReq);
    expect(secondAct.ok).toBe(true);
    expect(secondAct.deduplicated).toBe(true);
    expect(secondAct.actionReceiptId).toBe(firstAct.actionReceiptId);
    expect(h.mousePressedBySpace.get("research")).toBe(1);
    // 旧预期：幂等重放不执行任何页面脚本（h.executedScripts.length === execCountAfterFirst）；
    // 新预期（节点 2 B04 幂等回放前实时安检）：重放前仅允许执行只读 probeDomSecurityBlock（collectMarkers），严禁重新执行点击/采集步骤脚本。
    const replayScripts = h.executedScripts.slice(execCountAfterFirst);
    expect(replayScripts.every((s) => s.includes("collectMarkers") && !s.includes("LIMIT") && !s.includes("installClickProbe"))).toBe(true);

    // 旧预期：同 idempotencyKey 换步骤仍宽松返回旧成功结果；
    // 新预期（R2-B02 单源严格幂等）：同键换步骤或换 Space 必须拒绝并报 IDEMPOTENCY_CONFLICT。
    const conflictSteps = await manager.act({
      spaceId: "research",
      steps: [{ type: "click", ref: "@1" }],
      idempotencyKey: "idem-001",
    });
    expect(conflictSteps.ok).toBe(false);
    expect(conflictSteps.error).toContain("IDEMPOTENCY_CONFLICT");

    const conflictSpace = await manager.act({
      spaceId: "social",
      steps: sameReq.steps,
      idempotencyKey: "idem-001",
      returnDiff: true,
    });
    expect(conflictSpace.ok).toBe(false);
    expect(conflictSpace.error).toContain("IDEMPOTENCY_CONFLICT");

    // Space lifecycle: create, rename, clear
    const created = await manager.createSpace("测试工作区");
    const newId = created.activeSpaceId;
    expect(created.spaces.some((s) => s.name === "测试工作区")).toBe(true);
    const renamed = await manager.renameSpace(newId, "新名称");
    expect(renamed.spaces.find((s) => s.spaceId === newId)?.name).toBe("新名称");
    await manager.clearSpace(newId);
    expect(h.clearedPartitions).toContain(`persist:syn-space-${newId}`);
  });

  it("blocks high-risk payment action text and payment domains during act()", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    h.capturesBySpace.set("research", {
      url: "https://shop.example.com/cart",
      title: "Cart",
      textExcerpt: "Order summary",
      elements: [{ ref: "@1", role: "button", tag: "button", name: "确认付款 ¥299" }],
    });

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: h.createView,
    });
    await manager.inspect({ spaceId: "research" });

    const payClick = await manager.act({
      spaceId: "research",
      steps: [{ type: "click", ref: "@1" }],
    });
    expect(payClick.ok).toBe(false);
    expect(payClick.humanRequired?.reason).toBe("payment_blocked");

    const bankNav = await manager.act({
      spaceId: "research",
      steps: [{ type: "navigate", url: "https://www.alipay.com" }],
    });
    expect(bankNav.ok).toBe(false);
    expect(bankNav.humanRequired?.reason).toBe("payment_blocked");
  });

  it("hard-blocks click/type/extract and locks controlMode to human after 302 redirect or navigation into 1password/alipay or Turnstile", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    const viewsBySpace = new Map<string, ReturnType<typeof h.createView>>();

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const view = h.createView(space);
        viewsBySpace.set(space.spaceId, view);
        return view;
      },
    });

    await manager.navigate("https://example.com", "research");
    const wc = viewsBySpace.get("research")!.webContents as BrowserViewAdapter["webContents"] & {
      __emit: (event: string, ...args: unknown[]) => void;
    };

    // 1. 302 redirect to forbidden_protocol calls preventDefault()
    let prevented = false;
    wc.__emit("will-redirect", { preventDefault: () => { prevented = true; } }, "file:///etc/passwd");
    expect(prevented).toBe(true);
    expect(manager.getState().humanRequired?.reason).toBe("forbidden_protocol");

    // 2. 302 redirect into 1password.com locks controlMode === "human" and rejects click/type/extract
    manager.setControlMode("ai");
    wc.__emit("will-redirect", { preventDefault: () => {} }, "https://my.1password.com/vaults");
    await wc.loadURL("https://my.1password.com/vaults");
    expect(manager.getState().controlMode).toBe("human");
    expect(manager.getState().humanRequired?.reason).toBe("password_domain_blocked");

    const beforeBlockedExecs = h.executedScripts.length;
    for (const step of [
      { type: "click", selector: "#unlock" } as const,
      { type: "type", selector: "#master", text: "abc" } as const,
      { type: "extract" } as const,
    ]) {
      const res = await manager.act({ spaceId: "research", steps: [step] });
      expect(res.ok, step.type).toBe(false);
      expect(res.controlMode).toBe("human");
      expect(res.humanRequired?.reason).toBe("password_domain_blocked");
    }
    expect(h.executedScripts.length).toBe(beforeBlockedExecs);

    // 3. Even if view URL silently transitions to alipay.com while controlMode was ai, non-navigate step is rejected before DOM execution
    manager.setControlMode("ai");
    await wc.loadURL("https://www.alipay.com/cashier");
    const execCountBeforeAlipay = h.executedScripts.length;
    const alipayClick = await manager.act({
      spaceId: "research",
      steps: [{ type: "click", selector: "#pay" }],
    });
    expect(alipayClick.ok).toBe(false);
    expect(alipayClick.controlMode).toBe("human");
    expect(alipayClick.humanRequired?.reason).toBe("payment_blocked");
    expect(h.executedScripts.length).toBe(execCountBeforeAlipay);

    // 4. Turnstile captcha on inspect() switches controlMode to human and blocks subsequent click/type/extract
    manager.setControlMode("ai");
    await wc.loadURL("https://example.com/challenge");
    h.capturesBySpace.set("research", {
      url: "https://example.com/challenge",
      title: "Just a moment...",
      textExcerpt: "Verify you are human",
      markers: ["cf-turnstile"],
      elements: [{ ref: "@1", role: "button", tag: "button", name: "Continue" }],
    });
    const inspected = await manager.inspect({ spaceId: "research" });
    expect(inspected.ok).toBe(false);
    expect(inspected.controlMode).toBe("human");
    expect(inspected.humanRequired?.reason).toBe("captcha");

    const execCountBeforeCaptchaAct = h.executedScripts.length;
    const afterCaptcha = await manager.act({
      spaceId: "research",
      steps: [{ type: "extract" }],
    });
    expect(afterCaptcha.ok).toBe(false);
    expect(afterCaptcha.controlMode).toBe("human");
    expect(afterCaptcha.humanRequired?.reason).toBe("captcha");
    expect(h.executedScripts.length).toBe(execCountBeforeCaptchaAct);
  });

  it("supports stop navAction, redacted extract receipt text, and wait.selector polling", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let probeChecks = 0;
    let stopCalled = 0;
    let isLoading = true;

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const base = h.createView(space);
        const origExec = base.webContents.executeJavaScript;
        return {
          ...base,
          webContents: {
            ...base.webContents,
            isLoading: () => isLoading,
            stop: () => {
              stopCalled += 1;
              isLoading = false;
            },
            executeJavaScript: async <T>(code: string): Promise<T> => {
              // 适配 cdpDriver.ts 的 buildExtractScript（visitRoots + querySelector）
              if (code.includes("visitRoots")) {
                if (code.includes('"#ready"')) {
                  probeChecks += 1;
                  return { found: probeChecks >= 2, text: probeChecks >= 2 ? "ready" : "" } as T;
                }
                if (code.includes('"#missing"')) {
                  return { found: false, text: "" } as T;
                }
                if (code.includes('"#content"')) {
                  return {
                    found: true,
                    text: "Summary token sk-secret_1234567890abcdef1234567890 document.cookie",
                  } as T;
                }
              }
              return origExec<T>(code);
            },
          },
        };
      },
    });

    await manager.navigate("https://example.com", "research");
    const stoppedState = await manager.navAction("stop", "research");
    expect(stopCalled).toBe(1);
    expect(stoppedState.loading).toBe(false);

    const actRes = await manager.act({
      spaceId: "research",
      steps: [
        { type: "wait", selector: "#ready", ms: 500 },
        { type: "extract", selector: "#content" },
      ],
    });
    expect(actRes.ok).toBe(true);
    expect(probeChecks).toBe(2);
    expect(actRes.receipts[1]?.extractedText).toContain("Summary token");
    expect(actRes.receipts[1]?.extractedText).not.toContain("sk-secret_1234567890abcdef1234567890");
    expect(actRes.receipts[1]?.extractedText).not.toContain("document.cookie");

    const timeoutRes = await manager.act({
      spaceId: "research",
      steps: [{ type: "wait", selector: "#missing", ms: 60 }],
    });
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.receipts[0]?.ok).toBe(false);
    expect(timeoutRes.receipts[0]?.error).toContain("#missing");
  });

  it("brakes mid-combo on newly rendered captcha/2FA and deduplicates concurrent in-flight idempotencyKey while preserving receipts on snapshot error", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let stepCalls = 0;
    let showCaptchaAfterStep = false;
    let failInspect = false;
    let releaseDeferredStep!: () => void;
    let deferNextStep = false;

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const base = h.createView(space);
        return {
          ...base,
          webContents: {
            ...base.webContents,
            executeJavaScript: async <T>(code: string): Promise<T> => {
              if (code.includes("LIMIT")) {
                if (failInspect) throw new Error("inspect crashed");
                return {
                  url: base.webContents.getURL() || "https://example.com",
                  title: "Example",
                  textExcerpt: "Ready",
                  elements: [
                    { ref: "@1", role: "button", tag: "button", name: "Next" },
                    { ref: "@trigger-captcha", role: "button", tag: "button", name: "Continue" },
                    { ref: "@2", role: "button", tag: "button", name: "Finish" },
                  ],
                } as T;
              }
              if (code.includes("installClickProbe")) {
                stepCalls += 1;
                if (deferNextStep) {
                  deferNextStep = false;
                  await new Promise<void>((resolve) => {
                    releaseDeferredStep = resolve;
                  });
                }
                const isTrigger = code.includes("@trigger-captcha");
                if (isTrigger) {
                  showCaptchaAfterStep = true;
                }
                const name = isTrigger ? "Continue" : code.includes("@2") ? "Finish" : "Next";
                return {
                  found: true,
                  tag: "button",
                  role: "button",
                  name,
                  label: name,
                  editable: false,
                  triggersFileInput: false,
                  crossOriginFrame: false,
                  occluded: false,
                  centerX: 60,
                  centerY: 60,
                  probeId: "p-combo",
                } as T;
              }
              if (code.includes("__syn_click_probe_v2__")) {
                return {
                  pointerDown: 1,
                  clickDelivered: 1,
                  hitTargetOk: true,
                  wrongTargetHit: false,
                  isTrusted: true,
                } as T;
              }
              if (code.includes("collectMarkers")) {
                return (
                  showCaptchaAfterStep
                    ? {
                        url: "https://example.com/verify",
                        title: "Verify",
                        text: "Verify you are human",
                        markers: ["cf-turnstile"],
                        hasPasswordInput: false,
                        hasOtpInput: false,
                        hasVisibleInput: false,
                      }
                    : {
                        url: "https://example.com",
                        title: "Example",
                        text: "Ready",
                        markers: [],
                        hasPasswordInput: false,
                        hasOtpInput: false,
                        hasVisibleInput: false,
                      }
                ) as T;
              }
              return { ok: true } as T;
            },
          },
        };
      },
    });

    await manager.navigate("https://example.com", "research");
    const initSnap = await manager.inspect({ spaceId: "research" });
    expect(initSnap.ok).toBe(true);

    // 1. Mid-combo captcha detection stops remaining steps and locks controlMode to human
    const comboRes = await manager.act({
      spaceId: "research",
      steps: [
        { type: "click", ref: "@trigger-captcha" },
        { type: "click", ref: "@2" },
      ],
    });
    expect(comboRes.ok).toBe(false);
    expect(comboRes.controlMode).toBe("human");
    expect(comboRes.humanRequired?.reason).toBe("captcha");
    expect(comboRes.receipts).toHaveLength(2);
    expect(comboRes.receipts[0]?.ok).toBe(true);
    expect(comboRes.receipts[1]?.ok).toBe(false);
    expect(comboRes.receipts[1]?.blockedReason).toBe("captcha");
    expect(stepCalls).toBe(1);

    // 2. Concurrent in-flight idempotencyKey deduplicates without double execution
    showCaptchaAfterStep = false;
    await manager.setControlMode("ai");
    stepCalls = 0;
    deferNextStep = true;
    const reqPayload = {
      spaceId: "research",
      steps: [{ type: "click" as const, ref: "@1" }],
      idempotencyKey: "concurrent-idem-1",
    };
    const p1 = manager.act(reqPayload);
    const p2 = manager.act(reqPayload);
    await new Promise((r) => setTimeout(r, 10));
    expect(stepCalls).toBe(1);
    releaseDeferredStep();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r1.deduplicated).toBeUndefined();
    expect(r2.ok).toBe(true);
    expect(r2.deduplicated).toBe(true);
    expect(r2.actionReceiptId).toBe(r1.actionReceiptId);
    expect(r2.receipts[0]?.deduplicated).toBe(true);
    expect(stepCalls).toBe(1);

    // 3. Even if final snapshot inspect() throws, executed step receipts are preserved
    // 旧预期：快照采集抛错直接透传原始异常字符串（error 包含 "inspect crashed"）；
    // 新预期（节点 2 R2-6 fail-closed）：快照采集异常统一收敛为受保护的人工接管拦截（human_takeover + "页面快照采集异常或超时"），同时完整保留已执行步骤回执。
    failInspect = true;
    const snapFailRes = await manager.act({
      spaceId: "research",
      steps: [{ type: "click", ref: "@1" }],
      idempotencyKey: "snap-fail-keep-receipts",
    });
    expect(snapFailRes.ok).toBe(false);
    expect(snapFailRes.humanRequired?.reason).toBe("human_takeover");
    expect(snapFailRes.error).toContain("页面快照采集异常或超时");
    expect(snapFailRes.receipts).toHaveLength(1);
    expect(snapFailRes.receipts[0]?.ok).toBe(true);
  });

  it("hides native view keep-alive synchronously on setOverlayHidden(true) and drops stale capturePage after restore", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let resolveCapture!: (shot: { toDataURL: () => string }) => void;

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const base = h.createView(space);
        return {
          ...base,
          webContents: {
            ...base.webContents,
            capturePage: () =>
              new Promise<{ toDataURL: () => string }>((resolve) => {
                resolveCapture = resolve;
              }),
          },
        };
      },
    });

    await manager.attach({ x: 0, y: 0, width: 400, height: 600 });
    expect(h.attachedViews.size).toBe(1);
    expect(h.viewVisibility.get("research")).toBe(true);

    const hidePromise = manager.setOverlayHidden(true);
    // 旧预期：setOverlayHidden(true) 立即 removeChildView（attachedViews.size === 0）；
    // 新预期（Aura/Metal 保活，节点 1 N03）：保持底层 addChildView(view, 0) 挂载不销毁表面，且在 capturePage 返回前同步 setVisible(false)。
    expect(h.attachedViews.size).toBe(1);
    expect(h.viewVisibility.get("research")).toBe(false);
    expect(h.addChildCalls[h.addChildCalls.length - 1]?.index).toBe(0);

    // 节点 2 B04：setOverlayHidden(true) 在 capturePage 前先执行异步安全探测，等其进入 capturePage 后再触发 restore
    await vi.waitFor(() => {
      expect(typeof resolveCapture).toBe("function");
    });

    const restorePromise = manager.setOverlayHidden(false);
    expect(h.attachedViews.size).toBe(1);
    expect(h.viewVisibility.get("research")).toBe(true);

    resolveCapture({ toDataURL: () => "data:image/png;base64,STALE_CAPTURE" });
    const [, restored] = await Promise.all([hidePromise, restorePromise]);
    expect(restored.overlayHidden).toBe(false);
    expect(restored.snapshotDataUrl).toBeNull();
    expect(manager.getState().overlayHidden).toBe(false);
    expect(manager.getState().snapshotDataUrl).toBeNull();
    expect(h.attachedViews.size).toBe(1);
  });

  it("isolates per-space takeover with debugger.detach(), invalidates queued stale writes via controlEpoch, and supports stopAllSpaces", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    const cdpCommands: Array<{ spaceId: string; method: string; params?: Record<string, unknown> }> = [];
    const detachCounts = new Map<string, number>();
    let releaseFirstStep!: () => void;
    let firstTaskClicks = 0;
    let staleQueuedClicks = 0;

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const base = h.createView(space);
        let attached = false;
        const dbgListeners = new Map<string, Array<(...args: unknown[]) => void>>();
        const mockDebugger = {
          isAttached: () => attached,
          attach: () => {
            attached = true;
          },
          detach: () => {
            attached = false;
            detachCounts.set(space.spaceId, (detachCounts.get(space.spaceId) ?? 0) + 1);
          },
          sendCommand: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
            cdpCommands.push({ spaceId: space.spaceId, method, params });
            return {} as T;
          },
          on: (ev: string, fn: (...args: unknown[]) => void) => {
            const arr = dbgListeners.get(ev) ?? [];
            arr.push(fn);
            dbgListeners.set(ev, arr);
          },
          removeListener: (ev: string, fn: (...args: unknown[]) => void) => {
            const arr = dbgListeners.get(ev);
            if (!arr) return;
            const i = arr.indexOf(fn);
            if (i >= 0) arr.splice(i, 1);
          },
        };
        return {
          ...base,
          webContents: {
            ...base.webContents,
            debugger: mockDebugger,
            executeJavaScript: async <T>(code: string): Promise<T> => {
              if (code.includes("LIMIT")) {
                return {
                  url: `http://127.0.0.1:41000/${space.spaceId}`,
                  title: space.spaceId,
                  textExcerpt: `Space ${space.spaceId}`,
                  elements: [{ ref: "@e1", role: "button", tag: "button", name: "提交" }],
                } as T;
              }
              if (code.includes("collectMarkers")) {
                return {
                  url: `http://127.0.0.1:41000/${space.spaceId}`,
                  title: space.spaceId,
                  text: `Space ${space.spaceId}`,
                  markers: [],
                  hasPasswordInput: false,
                  hasOtpInput: false,
                  hasVisibleInput: false,
                } as T;
              }
              if (code.includes("installClickProbe")) {
                if (code.includes("#first-slow")) {
                  firstTaskClicks += 1;
                  await new Promise<void>((resolve) => {
                    releaseFirstStep = resolve;
                  });
                }
                if (code.includes("#stale-queued")) {
                  staleQueuedClicks += 1;
                }
                return {
                  found: true,
                  tag: "button",
                  role: "button",
                  name: "提交",
                  label: "提交",
                  editable: false,
                  triggersFileInput: false,
                  crossOriginFrame: false,
                  occluded: false,
                  centerX: 100,
                  centerY: 100,
                  probeId: "p1",
                } as T;
              }
              if (code.includes("__syn_click_probe_v2__")) {
                return {
                  pointerDown: 1,
                  clickDelivered: 1,
                  hitTargetOk: true,
                  wrongTargetHit: false,
                  isTrusted: true,
                } as T;
              }
              return { ok: true } as T;
            },
          },
        };
      },
    });

    await manager.navigate("http://127.0.0.1:41000/research", "research");
    await manager.navigate("http://127.0.0.1:41000/social", "social");

    // Queue task 1 (blocks mid-step) + task 2 (queued behind task 1) on research
    const task1Promise = manager.act({
      spaceId: "research",
      steps: [{ type: "click", selector: "#first-slow" }],
    });
    const queuedWritePromise = manager.act({
      spaceId: "research",
      steps: [{ type: "click", selector: "#stale-queued" }],
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(firstTaskClicks).toBe(1);

    // Take over ONLY research: must detach debugger, disable focus emulation, keep social in AI mode
    await manager.setControlMode("human", "人工核验东区", "research");
    expect(detachCounts.get("research")).toBeGreaterThanOrEqual(1);
    expect(
      cdpCommands.some(
        (c) =>
          c.spaceId === "research" &&
          c.method === "Emulation.setFocusEmulationEnabled" &&
          c.params?.enabled === false,
      ),
    ).toBe(true);

    // Space B (social) MUST remain unaffected while research is taken over
    const socialRes = await manager.act({
      spaceId: "social",
      steps: [{ type: "click", selector: "#social-ok" }],
    });
    expect(socialRes.ok).toBe(true);
    expect(socialRes.controlMode).toBe("ai");

    // Hand research back to AI BEFORE releasing task 1 -> queuedWritePromise captured old controlEpoch and MUST NOT resurrect!
    await manager.setControlMode("ai", undefined, "research");
    releaseFirstStep();
    const [task1Res, queuedRes] = await Promise.all([task1Promise, queuedWritePromise]);
    expect(task1Res.ok).toBe(false);
    expect(queuedRes.ok).toBe(false);
    expect(queuedRes.error).toContain("SPACE_CONTROL_CHANGED");
    expect(staleQueuedClicks).toBe(0);

    // stopAllSpaces locks every space into human mode and releases control
    const stoppedAll = await manager.stopAllSpaces("全局急停测试");
    expect(stoppedAll.spaces.every((s) => s.controlMode === "human")).toBe(true);
    const blockedSocial = await manager.act({ spaceId: "social", steps: [{ type: "reload" }] });
    expect(blockedSocial.ok).toBe(false);
    expect(blockedSocial.humanRequired?.reason).toBe("human_takeover");
    expect(blockedSocial.humanRequired?.detail).toContain("请本轮停止对该 Space 的一切重试");
  });

  it("hard-rejects UNKNOWN_SPACE on inspect & act without touching activeSpaceId and supports inspect(mode:'spaces')", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: h.createView,
    });

    await manager.ensureSpacesLoaded();
    const scriptsBefore = h.executedScripts.length;

    const spacesRes = await manager.inspect({ mode: "spaces" });
    expect(spacesRes.ok).toBe(true);
    expect(spacesRes.snapshotId).toBe("spaces-only");
    expect(spacesRes.spaces?.map((s) => s.spaceId)).toEqual(["research", "social", "dev"]);
    expect(h.executedScripts.length).toBe(scriptsBefore);

    const badInspect = await manager.inspect({ spaceId: "ghost_space_404" });
    expect(badInspect.ok).toBe(false);
    expect(badInspect.error).toContain("UNKNOWN_SPACE");
    expect(badInspect.error).toContain("ghost_space_404");

    const badAct = await manager.act({
      spaceId: "ghost_space_404",
      steps: [{ type: "click", selector: "#btn" }],
    });
    expect(badAct.ok).toBe(false);
    expect(badAct.error).toContain("UNKNOWN_SPACE");
    expect(h.executedScripts.length).toBe(scriptsBefore);
  });

  it("dispatches single-request multi-task tasks[] concurrently and rejects invalid BrowserActRequest combinations", async () => {
    expect(validateBrowserActRequest({}).ok).toBe(false);
    expect(
      validateBrowserActRequest({
        steps: [{ type: "reload" }],
        tasks: [{ taskId: "t1", spaceId: "research", steps: [{ type: "reload" }] }],
      }).ok,
    ).toBe(false);
    expect(
      validateBrowserActRequest({
        tasks: [
          { taskId: "dup", spaceId: "research", steps: [{ type: "reload" }] },
          { taskId: "dup", spaceId: "social", steps: [{ type: "reload" }] },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateBrowserActRequest({
        tasks: [
          { taskId: "t1", spaceId: "research", idempotencyKey: "same-k", steps: [{ type: "reload" }] },
          { taskId: "t2", spaceId: "social", idempotencyKey: "same-k", steps: [{ type: "reload" }] },
        ],
      }).ok,
    ).toBe(false);

    const dataDir = await makeTempDir();
    const h = createMockHarness();
    const entered = new Set<string>();
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const base = h.createView(space);
        return {
          ...base,
          webContents: {
            ...base.webContents,
            executeJavaScript: async <T>(code: string): Promise<T> => {
              if (code.includes("LIMIT")) {
                return { url: `http://127.0.0.1/${space.spaceId}`, title: space.spaceId, textExcerpt: "ok", elements: [] } as T;
              }
              if (code.includes("visitRoots")) {
                entered.add(space.spaceId);
                if (entered.size === 2) releaseBarrier();
                await barrier;
                return { found: true, text: `DONE_${space.spaceId}` } as T;
              }
              return { ok: true } as T;
            },
          },
        };
      },
    });

    const invalidBoth = await manager.act({
      steps: [{ type: "reload" }],
      tasks: [{ taskId: "t1", spaceId: "research", steps: [{ type: "reload" }] }],
    });
    expect(invalidBoth.ok).toBe(false);
    expect(invalidBoth.error).toContain("INVALID_ACT_REQUEST");

    const batchRes = await manager.act({
      idempotencyKey: "batch-concurrent-1",
      tasks: [
        { taskId: "lane-a", spaceId: "research", steps: [{ type: "extract", selector: "#out", expectText: "DONE_research" }] },
        { taskId: "lane-b", spaceId: "social", steps: [{ type: "extract", selector: "#out", expectText: "DONE_social" }] },
      ],
    });
    expect(batchRes.ok).toBe(true);
    expect(batchRes.tasks).toHaveLength(2);
    expect(batchRes.tasks?.every((t) => t.ok && t.status === "completed")).toBe(true);
    expect(entered.has("research") && entered.has("social")).toBe(true);
  });

  it("resumes in-task step checkpoints without re-clicking step 0 and blocks auto-retry on CLICK_OUTCOME_UNCERTAIN", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let submitClicks = 0;
    let extractCalls = 0;
    let uncertainClicks = 0;
    let mode: "recover" | "uncertain" = "recover";

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const base = h.createView(space);
        const baseDbg = base.webContents.debugger!;
        return {
          ...base,
          webContents: {
            ...base.webContents,
            debugger: {
              ...baseDbg,
              sendCommand: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
                if (method === "Input.dispatchMouseEvent" && params?.type === "mousePressed") {
                  if (mode === "recover") submitClicks += 1;
                  else uncertainClicks += 1;
                }
                return baseDbg.sendCommand<T>(method, params);
              },
            },
            executeJavaScript: async <T>(code: string): Promise<T> => {
              if (code.includes("LIMIT")) {
                return { url: "http://127.0.0.1/settlement-submit", title: "Settlement", textExcerpt: "ok", elements: [] } as T;
              }
              if (code.includes("collectMarkers")) {
                return {
                  url: "http://127.0.0.1/settlement-submit",
                  title: "Settlement",
                  text: "ok",
                  markers: [],
                  hasPasswordInput: false,
                  hasOtpInput: false,
                  hasVisibleInput: false,
                } as T;
              }
              if (code.includes("installClickProbe")) {
                return {
                  found: true,
                  tag: "button",
                  role: "button",
                  name: "确认核销入账",
                  label: "确认核销入账",
                  editable: false,
                  triggersFileInput: false,
                  crossOriginFrame: false,
                  occluded: false,
                  centerX: 50,
                  centerY: 50,
                  probeId: "p-settle",
                } as T;
              }
              if (code.includes("__syn_click_probe_v2__")) {
                if (mode === "recover") {
                  return {
                    pointerDown: 1,
                    clickDelivered: 1,
                    hitTargetOk: true,
                    wrongTargetHit: false,
                    isTrusted: true,
                  } as T;
                }
                return {
                  pointerDown: 1,
                  clickDelivered: 0,
                  hitTargetOk: false,
                  wrongTargetHit: false,
                  isTrusted: false,
                } as T;
              }
              if (code.includes("visitRoots")) {
                extractCalls += 1;
                return {
                  found: true,
                  text: extractCalls === 1 ? "SYNC_PENDING|WK-9002" : "SETTLED_OK|WK-9002",
                } as T;
              }
              return { ok: true } as T;
            },
          },
        };
      },
    });

    await manager.navigate("http://127.0.0.1/settlement-submit", "research");
    const steps = [
      { type: "click" as const, selector: "#btn-submit-settlement" },
      { type: "extract" as const, selector: "#settlement-sync-status", expectText: "SETTLED_OK" },
    ];

    // Run 1: step 0 click succeeds (submitClicks=1), step 1 extract sees SYNC_PENDING -> fails
    const first = await manager.act({ spaceId: "research", idempotencyKey: "idem-wk9002", steps });
    expect(first.ok).toBe(false);
    expect(submitClicks).toBe(1);
    expect(first.receipts[0]?.ok).toBe(true);
    expect(first.receipts[1]?.ok).toBe(false);
    expect(first.receipts[1]?.error).toContain("EXTRACT_EXPECT_MISMATCH");

    // Run 2 (same idempotencyKey + same steps): step 0 skipped (deduplicated:true), submitClicks STAYS 1, step 1 reads SETTLED_OK
    const retry = await manager.act({ spaceId: "research", idempotencyKey: "idem-wk9002", steps });
    expect(retry.ok).toBe(true);
    expect(submitClicks).toBe(1);
    expect(retry.receipts[0]?.deduplicated).toBe(true);
    expect(retry.receipts[1]?.ok).toBe(true);
    expect(retry.receipts[1]?.extractedText).toContain("SETTLED_OK");

    // Uncertain click outcome: refuses automatic replay on same idempotencyKey
    mode = "uncertain";
    const uFirst = await manager.act({
      spaceId: "research",
      idempotencyKey: "idem-wk9003",
      steps: [{ type: "click", selector: "#btn-submit-settlement" }],
    });
    expect(uFirst.ok).toBe(false);
    expect(uFirst.error).toContain("UNCERTAIN_STEP_OUTCOME");
    expect(uFirst.error).toContain("CLICK_OUTCOME_UNCERTAIN");
    expect(uncertainClicks).toBe(1);

    const uRetry = await manager.act({
      spaceId: "research",
      idempotencyKey: "idem-wk9003",
      steps: [{ type: "click", selector: "#btn-submit-settlement" }],
    });
    expect(uRetry.ok).toBe(false);
    expect(uRetry.error).toContain("UNCERTAIN_STEP_OUTCOME");
    expect(uncertainClicks).toBe(1);
  });

  it("keeps @eN stable across banner insertion, blocks row-context swap & file input, and wipes snapshot data in blocked/human states", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let targetContextKey = "row=WK-7001:东区核销单|self=btn-row-confirm";
    let targetInputType: string | undefined;
    let targetTag = "button";
    let targetName = "确认处理";
    let realClickCount = 0;

    h.capturesBySpace.set("research", {
      url: "http://127.0.0.1/mutation-lab",
      title: "Mutation Lab",
      textExcerpt: "工单核销页",
      elements: [
        {
          ref: "@e2",
          role: "button",
          tag: "button",
          name: "确认处理",
          contextKey: "row=WK-7001:东区核销单|self=btn-row-confirm",
        },
        {
          ref: "@e9",
          role: "input",
          tag: "input",
          inputType: "file",
          name: "上传凭证",
        },
      ],
    });

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const base = h.createView(space);
        const baseDbg = base.webContents.debugger!;
        return {
          ...base,
          webContents: {
            ...base.webContents,
            debugger: {
              ...baseDbg,
              sendCommand: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
                if (method === "Input.dispatchMouseEvent" && params?.type === "mousePressed") {
                  realClickCount += 1;
                }
                return baseDbg.sendCommand<T>(method, params);
              },
            },
            executeJavaScript: async <T>(code: string): Promise<T> => {
              if (code.includes("LIMIT")) {
                return h.capturesBySpace.get(space.spaceId) as T;
              }
              if (code.includes("collectMarkers")) {
                return {
                  url: "http://127.0.0.1/mutation-lab",
                  title: "Mutation Lab",
                  text: "工单核销页",
                  markers: [],
                  hasPasswordInput: false,
                  hasOtpInput: false,
                  hasVisibleInput: false,
                } as T;
              }
              if (code.includes("installClickProbe")) {
                if (code.includes("@e9")) {
                  return {
                    found: true,
                    tag: "input",
                    inputType: "file",
                    role: "input",
                    name: "上传凭证",
                    label: "上传凭证",
                    editable: false,
                    triggersFileInput: true,
                    crossOriginFrame: false,
                    occluded: false,
                    centerX: 20,
                    centerY: 20,
                    probeId: "p-file",
                  } as T;
                }
                return {
                  found: true,
                  tag: targetTag,
                  inputType: targetInputType,
                  role: "button",
                  name: targetName,
                  label: targetName,
                  contextKey: targetContextKey,
                  editable: false,
                  triggersFileInput: false,
                  crossOriginFrame: false,
                  occluded: false,
                  centerX: 40,
                  centerY: 40,
                  probeId: "p-ctx",
                } as T;
              }
              if (code.includes("__syn_click_probe_v2__")) {
                return {
                  pointerDown: 1,
                  clickDelivered: 1,
                  hitTargetOk: true,
                  wrongTargetHit: false,
                  isTrusted: true,
                } as T;
              }
              return { ok: true } as T;
            },
          },
        };
      },
    });

    await manager.navigate("http://127.0.0.1/mutation-lab", "research");
    const snap = await manager.inspect({ spaceId: "research" });
    expect(snap.ok).toBe(true);
    expect(snap.elements[0]?.ref).toBe("@e2");

    // 1. After banner insertion, @e2 still resolves to matching name + contextKey -> click succeeds
    const stableClick = await manager.act({ spaceId: "research", steps: [{ type: "click", ref: "@e2" }] });
    expect(stableClick.ok).toBe(true);
    expect(realClickCount).toBe(1);

    // 2. Row context swapped WK-7001 -> WK-7002 while button name stays "确认处理" -> rejected with TARGET_CONTEXT_CHANGED, 0 clicks!
    targetContextKey = "row=WK-7002:西区争议单|self=btn-row-confirm";
    const swappedClick = await manager.act({ spaceId: "research", steps: [{ type: "click", ref: "@e2" }] });
    expect(swappedClick.ok).toBe(false);
    expect(swappedClick.error).toContain("TARGET_CONTEXT_CHANGED");
    expect(realClickCount).toBe(1);

    // 3. Clicking <input type="file"> stops and requests human file_picker_required
    const fileClick = await manager.act({ spaceId: "research", steps: [{ type: "click", ref: "@e9" }] });
    expect(fileClick.ok).toBe(false);
    expect(fileClick.humanRequired?.reason).toBe("file_picker_required");
    expect(realClickCount).toBe(1);

    // 4. In human_takeover mode, inspect(mode:'diff', includeScreenshot:true) wipes elements/textExcerpt/screenshotDataUrl/added/changed
    const humanInspect = await manager.inspect({
      spaceId: "research",
      mode: "diff",
      sinceSnapshotId: snap.snapshotId,
      includeScreenshot: true,
    });
    expect(humanInspect.ok).toBe(false);
    expect(humanInspect.elements).toEqual([]);
    expect(humanInspect.textExcerpt).toBe("");
    expect(humanInspect.screenshotDataUrl).toBeUndefined();
    expect(humanInspect.added).toBeUndefined();
    expect(humanInspect.changed).toBeUndefined();
  });

  it("B01: aborts type(clear:true, pressEnter:true) immediately on mousePressed takeover with 0 Backspace, 0 insertText, 0 Enter and detached debugger", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let triggeredTakeover = false;
    let manager!: BrowserEngineManager;
    let takeoverPromise: Promise<unknown> | null = null;

    h.capturesBySpace.set("research", {
      url: "http://127.0.0.1:41000/form",
      title: "Form",
      textExcerpt: "备注表单",
      elements: [{ ref: "@e1", role: "textbox", tag: "input", inputType: "text", name: "备注" }],
    });

    manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const base = h.createView(space);
        const baseDbg = base.webContents.debugger!;
        return {
          ...base,
          webContents: {
            ...base.webContents,
            debugger: {
              ...baseDbg,
              sendCommand: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
                const res = await baseDbg.sendCommand<T>(method, params);
                if (method === "Input.dispatchMouseEvent" && params?.type === "mousePressed" && !triggeredTakeover) {
                  triggeredTakeover = true;
                  takeoverPromise = manager.setControlMode("human", "紧急人工接管", "research");
                }
                return res;
              },
            },
          },
        };
      },
    });

    await manager.navigate("http://127.0.0.1:41000/form", "research");
    await manager.inspect({ spaceId: "research" });

    const typeRes = await manager.act({
      spaceId: "research",
      steps: [{ type: "type", ref: "@e1", text: "售后核销备注", clear: true, pressEnter: true }],
    });
    if (takeoverPromise) await takeoverPromise;

    expect(triggeredTakeover).toBe(true);
    expect(typeRes.ok).toBe(false);
    expect(h.cdpCommands.filter((c) => c.method === "Input.dispatchKeyEvent" && c.params?.key === "Backspace")).toHaveLength(0);
    expect(h.cdpCommands.filter((c) => c.method === "Input.insertText")).toHaveLength(0);
    expect(h.cdpCommands.filter((c) => c.method === "Input.dispatchKeyEvent" && c.params?.key === "Enter")).toHaveLength(0);
    expect(h.debuggersBySpace.get("research")?.isAttached()).toBe(false);
  });

  it("B02: stopAllSpaces flips all spaces to human synchronously even while first space releaseControl is delayed and prevents queued space-2 submit", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let releaseResearchDetach!: () => void;
    let releaseFirstStep!: () => void;
    let socialGateEntered = false;

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const base = h.createView(space);
        const baseDbg = base.webContents.debugger as MockDebuggerController;
        const origExec = base.webContents.executeJavaScript;
        return {
          ...base,
          webContents: {
            ...base.webContents,
            debugger: {
              ...baseDbg,
              sendCommand: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
                if (space.spaceId === "research" && method === "Emulation.setFocusEmulationEnabled" && params?.enabled === false) {
                  await new Promise<void>((r) => {
                    releaseResearchDetach = r;
                  });
                }
                return baseDbg.sendCommand<T>(method, params);
              },
            },
            executeJavaScript: async <T>(code: string): Promise<T> => {
              if (space.spaceId === "social" && code.includes("visitRoots")) {
                socialGateEntered = true;
                await new Promise<void>((r) => {
                  releaseFirstStep = r;
                });
                return { found: true, text: "done" } as T;
              }
              return origExec<T>(code);
            },
          },
        };
      },
    });

    await manager.navigate("http://127.0.0.1:41000/r", "research");
    await manager.navigate("http://127.0.0.1:41000/s", "social");

    const socialTask1 = manager.act({ spaceId: "social", steps: [{ type: "extract", selector: "#gate" }] });
    const socialQueuedWrite = manager.act({ spaceId: "social", steps: [{ type: "click", selector: "#submit-social" }] });
    await vi.waitFor(() => expect(socialGateEntered).toBe(true));

    const stopPromise = manager.stopAllSpaces("急停所有工作区");
    // Wait a tick for ensureSpacesLoaded -> synchronous freezeSpaceSync loop MUST have already flipped all spaces to human BEFORE releaseControl resolves!
    await vi.waitFor(() => {
      expect(typeof releaseResearchDetach).toBe("function");
    });
    expect(manager.getState().spaces.every((s) => s.controlMode === "human")).toBe(true);

    releaseResearchDetach();
    releaseFirstStep();
    await stopPromise;
    const [, queuedRes] = await Promise.all([socialTask1, socialQueuedWrite]);
    expect(queuedRes.ok).toBe(false);
    expect(h.mousePressedBySpace.get("social") ?? 0).toBe(0);
  });

  it("B03 & B04 & MAC-PROD-P1-03: takeover mid-inspect drops screenshot/text and detaches; direct first-step extract and setOverlayHidden(true) on 2FA/captcha leak nothing and detach immediately", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let resolveInspectShot!: (shot: { toDataURL: () => string }) => void;
    let overlayCaptureCalls = 0;

    h.capturesBySpace.set("research", {
      url: "http://127.0.0.1:41000/normal",
      title: "Normal",
      textExcerpt: "Sensitive body",
      elements: [{ ref: "@e1", role: "button", tag: "button", name: "Go" }],
    });
    h.capturesBySpace.set("social", {
      url: "http://127.0.0.1:41000/2fa",
      title: "Two-Factor Verification",
      textExcerpt: "请输入 6 位动态验证码 OTP Secret-998877",
      markers: ["cf-turnstile"],
      hasOtpInput: true,
      hasVisibleInput: true,
      elements: [],
    });
    h.capturesBySpace.set("dev", {
      url: "http://127.0.0.1:41000/captcha-overlay",
      title: "Verify human",
      textExcerpt: "Verify you are human",
      markers: ["cf-turnstile"],
      elements: [],
    });

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const base = h.createView(space);
        return {
          ...base,
          webContents: {
            ...base.webContents,
            capturePage: async () => {
              if (space.spaceId === "research") {
                return new Promise<{ toDataURL: () => string }>((resolve) => {
                  resolveInspectShot = resolve;
                });
              }
              if (space.spaceId === "dev") {
                overlayCaptureCalls += 1;
              }
              return { toDataURL: () => "data:image/png;base64,LEAKED_SHOT" };
            },
          },
        };
      },
    });

    // B03: delayed inspect(includeScreenshot:true) interrupted by human takeover
    await manager.navigate("http://127.0.0.1:41000/normal", "research");
    const inspectPromise = manager.inspect({ spaceId: "research", includeScreenshot: true });
    await vi.waitFor(() => expect(typeof resolveInspectShot).toBe("function"));
    await manager.setControlMode("human", "保护隐私接管", "research");
    resolveInspectShot({ toDataURL: () => "data:image/png;base64,SENSITIVE_SHOT" });

    const blockedInspect = await inspectPromise;
    expect(blockedInspect.ok).toBe(false);
    expect(blockedInspect.screenshotDataUrl).toBeUndefined();
    expect(blockedInspect.textExcerpt).toBe("");
    expect(blockedInspect.elements).toEqual([]);
    expect(h.debuggersBySpace.get("research")?.isAttached()).toBe(false);

    // B04 & MAC-PROD-P1-03: direct first-step extract on 2FA/captcha page WITHOUT prior inspect
    await manager.navigate("http://127.0.0.1:41000/2fa", "social");
    const directExtract = await manager.act({
      spaceId: "social",
      steps: [{ type: "extract" }],
    });
    expect(directExtract.ok).toBe(false);
    expect(directExtract.controlMode).toBe("human");
    expect(["captcha", "two_factor"]).toContain(directExtract.humanRequired?.reason);
    expect(JSON.stringify(directExtract)).not.toContain("Secret-998877");
    expect(directExtract.receipts[0]?.extractedText).toBeUndefined();
    expect(h.debuggersBySpace.get("social")?.isAttached()).toBe(false);

    // B04: setOverlayHidden(true) on captcha page WITHOUT prior inspect -> 0 capturePage, null snapshot, human lock + detached debugger
    await manager.switchSpace("dev");
    await manager.attach({ x: 0, y: 0, width: 600, height: 500 });
    await manager.navigate("http://127.0.0.1:41000/captcha-overlay", "dev");
    const hiddenCaptcha = await manager.setOverlayHidden(true);
    expect(hiddenCaptcha.snapshotDataUrl).toBeNull();
    expect(hiddenCaptcha.controlMode).toBe("human");
    expect(overlayCaptureCalls).toBe(0);
    expect(h.debuggersBySpace.get("dev")?.isAttached()).toBe(false);
  });

  it("B05: real DOM capture+verify issues new @e2 on virtual-list node reuse, rejects stale @e1 with TARGET_CONTEXT_CHANGED (0 clicks), and keeps refs monotonic across documents", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let activeWin = new HappyWindow({ url: "http://127.0.0.1:41000/tickets-v1" });

    const patchDomWindow = (w: HappyWindow, html: string) => {
      w.document.body.innerHTML = html;
      const rect = { left: 20, top: 20, width: 120, height: 32, right: 140, bottom: 52, x: 20, y: 20, toJSON: () => ({}) };
      (w.HTMLElement.prototype as unknown as { getBoundingClientRect: () => typeof rect }).getBoundingClientRect = () => rect;
      (w.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
      (w.document as unknown as { elementFromPoint: () => unknown }).elementFromPoint = () => w.document.getElementById("row-btn");
    };

    patchDomWindow(
      activeWin,
      '<table><tbody><tr id="row-1" data-ticket="WK-A"><td>东区工单A</td><td><button id="row-btn">确认处理</button></td></tr></tbody></table>',
    );

    const closedWindows: HappyWindow[] = [activeWin];
    let wcEmit!: (event: string, ...args: unknown[]) => void;

    try {
      const manager = new BrowserEngineManager({
        dataDir,
        getMainWindow: () => h.mainWindow,
        createView: (space) => {
          const base = h.createView(space);
          wcEmit = (base.webContents as unknown as { __emit: (ev: string, ...args: unknown[]) => void }).__emit;
          return {
            ...base,
            webContents: {
              ...base.webContents,
              getURL: () => activeWin.location.href,
              getTitle: () => "工单核销台",
              executeJavaScript: async <T>(code: string): Promise<T> => {
                return activeWin.eval(code) as T;
              },
            },
          };
        },
      });

      // Step 1: inspect ticket A -> gets @e1
      const snapA = await manager.inspect({ spaceId: "research" });
      expect(snapA.ok).toBe(true);
      expect(snapA.elements).toHaveLength(1);
      expect(snapA.elements[0]?.ref).toBe("@e1");
      expect(snapA.elements[0]?.contextKey).toContain("WK-A");

      // Step 2: virtual-list reuses the EXACT SAME <button id="row-btn"> DOM node for ticket B
      const tr = activeWin.document.getElementById("row-1")!;
      tr.setAttribute("data-ticket", "WK-B");
      tr.querySelector("td")!.textContent = "西区争议单B";

      // Step 3: re-inspect MUST issue new ref @e2 and mark @e1 superseded without overwriting @e1
      const snapB = await manager.inspect({ spaceId: "research" });
      expect(snapB.ok).toBe(true);
      expect(snapB.elements).toHaveLength(1);
      expect(snapB.elements[0]?.ref).toBe("@e2");
      expect(snapB.elements[0]?.contextKey).toContain("WK-B");

      // Step 4: clicking stale @e1 MUST fail with TARGET_CONTEXT_CHANGED and 0 mouse clicks!
      const staleClick = await manager.act({
        spaceId: "research",
        steps: [{ type: "click", ref: "@e1" }],
      });
      expect(staleClick.ok).toBe(false);
      expect(staleClick.error).toContain("TARGET_CONTEXT_CHANGED");
      expect(h.mousePressedBySpace.get("research") ?? 0).toBe(0);

      // Step 5: cross-document navigation keeps ref numbers strictly monotonic (>= @e3, never resets to @e1)
      const nextWin = new HappyWindow({ url: "http://127.0.0.1:41000/tickets-v2" });
      closedWindows.push(nextWin);
      patchDomWindow(
        nextWin,
        '<table><tbody><tr id="row-2" data-ticket="WK-C"><td>新文档工单C</td><td><button id="row-btn">提交核销</button></td></tr></tbody></table>',
      );
      activeWin = nextWin;
      wcEmit("did-navigate", "http://127.0.0.1:41000/tickets-v2");

      const snapC = await manager.inspect({ spaceId: "research" });
      expect(snapC.ok).toBe(true);
      expect(snapC.elements[0]?.ref).toBe("@e3");
    } finally {
      for (const w of closedWindows) {
        await w.close();
      }
    }
  });

  it("B06 & B07: rejects mousedown-only click, blocks type on payment button/readonly input, blocks file label & Page.fileChooserOpened, and skips Enter on TYPE_NO_EFFECT", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let scenario: "mousedown_only" | "pay_button" | "readonly_input" | "file_label" | "file_chooser_event" | "type_no_effect" = "mousedown_only";

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const base = h.createView(space);
        const baseDbg = base.webContents.debugger as MockDebuggerController;
        const origExec = base.webContents.executeJavaScript;
        return {
          ...base,
          webContents: {
            ...base.webContents,
            debugger: {
              ...baseDbg,
              sendCommand: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
                const res = await baseDbg.sendCommand<T>(method, params);
                if (scenario === "file_chooser_event" && method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") {
                  baseDbg.__emitMessage("Page.fileChooserOpened", { mode: "selectSingle" });
                }
                return res;
              },
            },
            executeJavaScript: async <T>(code: string): Promise<T> => {
              if (code.includes("installClickProbe")) {
                if (scenario === "pay_button") {
                  return {
                    found: true,
                    tag: "button",
                    role: "button",
                    name: "确认付款",
                    label: "确认付款",
                    editable: false,
                    triggersFileInput: false,
                    crossOriginFrame: false,
                    occluded: false,
                    centerX: 40,
                    centerY: 40,
                    probeId: "p-pay",
                  } as T;
                }
                if (scenario === "readonly_input") {
                  return {
                    found: true,
                    tag: "input",
                    inputType: "text",
                    role: "textbox",
                    name: "只读单号",
                    label: "只读单号",
                    editable: false,
                    triggersFileInput: false,
                    crossOriginFrame: false,
                    occluded: false,
                    centerX: 40,
                    centerY: 40,
                    probeId: "p-ro",
                  } as T;
                }
                if (scenario === "file_label") {
                  return {
                    found: true,
                    tag: "label",
                    role: "label",
                    name: "选择凭证文件",
                    label: "选择凭证文件",
                    editable: false,
                    triggersFileInput: true,
                    crossOriginFrame: false,
                    occluded: false,
                    centerX: 40,
                    centerY: 40,
                    probeId: "p-lbl",
                  } as T;
                }
                if (scenario === "type_no_effect") {
                  return {
                    found: true,
                    tag: "input",
                    inputType: "text",
                    role: "textbox",
                    name: "工单备注",
                    label: "工单备注",
                    editable: true,
                    triggersFileInput: false,
                    crossOriginFrame: false,
                    occluded: false,
                    centerX: 40,
                    centerY: 40,
                    probeId: "p-tne",
                  } as T;
                }
                return {
                  found: true,
                  tag: "button",
                  role: "button",
                  name: "普通按钮",
                  label: "普通按钮",
                  editable: false,
                  triggersFileInput: false,
                  crossOriginFrame: false,
                  occluded: false,
                  centerX: 40,
                  centerY: 40,
                  probeId: "p-gen",
                } as T;
              }
              if (code.includes("__syn_click_probe_v2__")) {
                if (scenario === "mousedown_only") {
                  return {
                    pointerDown: 1,
                    clickDelivered: 0,
                    hitTargetOk: false,
                    wrongTargetHit: false,
                    isTrusted: true,
                  } as T;
                }
                return {
                  pointerDown: 1,
                  clickDelivered: 1,
                  hitTargetOk: true,
                  wrongTargetHit: false,
                  isTrusted: true,
                } as T;
              }
              if (code.includes('"value" in el') && scenario === "type_no_effect") {
                return { ok: true, value: "" } as T;
              }
              return origExec<T>(code);
            },
          },
        };
      },
    });

    await manager.navigate("http://127.0.0.1:41000/b06-b07", "research");

    // B06: pointerDown === 1 but clickDelivered === 0 MUST NOT report verified
    scenario = "mousedown_only";
    const mdOnly = await manager.act({ spaceId: "research", steps: [{ type: "click", selector: "#btn" }] });
    expect(mdOnly.ok).toBe(false);
    expect(mdOnly.receipts[0]?.verification).toBe("uncertain");
    expect(mdOnly.error).toContain("CLICK_OUTCOME_UNCERTAIN");

    // B07: type on button named "确认付款" -> payment_blocked with 0 new mousePressed / 0 insertText
    const clicksBeforeGuards = h.mousePressedBySpace.get("research") ?? 0;
    scenario = "pay_button";
    const payType = await manager.act({ spaceId: "research", steps: [{ type: "type", selector: "#pay", text: "100" }] });
    expect(payType.ok).toBe(false);
    expect(payType.humanRequired?.reason).toBe("payment_blocked");
    expect(h.mousePressedBySpace.get("research")).toBe(clicksBeforeGuards);
    expect(h.cdpCommands.filter((c) => c.method === "Input.insertText")).toHaveLength(0);

    // B07: type on readonly input -> TARGET_NOT_EDITABLE with 0 new mousePressed / 0 insertText
    await manager.setControlMode("ai", undefined, "research");
    scenario = "readonly_input";
    const roType = await manager.act({ spaceId: "research", steps: [{ type: "type", selector: "#ro", text: "abc" }] });
    expect(roType.ok).toBe(false);
    expect(roType.error).toContain("TARGET_NOT_EDITABLE");
    expect(h.mousePressedBySpace.get("research")).toBe(clicksBeforeGuards);
    expect(h.cdpCommands.filter((c) => c.method === "Input.insertText")).toHaveLength(0);

    // B07: click on <label> wrapping/targeting input[type=file] -> file_picker_required with 0 new mousePressed
    scenario = "file_label";
    const lblRes = await manager.act({ spaceId: "research", steps: [{ type: "click", selector: "label.upload" }] });
    expect(lblRes.ok).toBe(false);
    expect(lblRes.humanRequired?.reason).toBe("file_picker_required");
    expect(h.mousePressedBySpace.get("research")).toBe(clicksBeforeGuards);

    // B07: click triggering CDP Page.fileChooserOpened -> cancels file chooser & locks file_picker_required
    await manager.setControlMode("ai", undefined, "research");
    scenario = "file_chooser_event";
    const chooserRes = await manager.act({ spaceId: "research", steps: [{ type: "click", selector: "#hidden-upload-trigger" }] });
    expect(chooserRes.ok).toBe(false);
    expect(chooserRes.humanRequired?.reason).toBe("file_picker_required");
    expect(
      h.cdpCommands.some((c) => c.method === "Page.handleFileChooser" && c.params?.action === "cancel"),
    ).toBe(true);

    // B07: type(..., pressEnter:true) when text readback fails -> TYPE_NO_EFFECT and 0 Enter keys sent
    await manager.setControlMode("ai", undefined, "research");
    scenario = "type_no_effect";
    const tneRes = await manager.act({
      spaceId: "research",
      steps: [{ type: "type", selector: "#note", text: "售后单-西湖仓", pressEnter: true }],
    });
    expect(tneRes.ok).toBe(false);
    expect(tneRes.error).toContain("TYPE_NO_EFFECT");
    expect(h.cdpCommands.filter((c) => c.method === "Input.dispatchKeyEvent" && c.params?.key === "Enter")).toHaveLength(0);
  });

  it("B08, B09 & N05: session-change tombstone blocks 2 consecutive retries, importCookies freezes space during delay, uncertain tombstone survives >1000 normal keys, and N05 rewrites deduplicated taskId", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let uncertainClickMode = false;
    let releaseCookieSet!: () => void;

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      clearPartitionStorage: async () => {},
      getSessionCookies: async () => ({
        set: async () => {
          await new Promise<void>((r) => {
            releaseCookieSet = r;
          });
        },
      }),
      createView: (space) => {
        const base = h.createView(space);
        const origExec = base.webContents.executeJavaScript;
        return {
          ...base,
          webContents: {
            ...base.webContents,
            executeJavaScript: async <T>(code: string): Promise<T> => {
              if (!code.includes("installClickProbe") && code.includes("__syn_click_probe_v2__") && uncertainClickMode) {
                return {
                  pointerDown: 1,
                  clickDelivered: 0,
                  hitTargetOk: false,
                  wrongTargetHit: false,
                  isTrusted: false,
                } as T;
              }
              return origExec<T>(code);
            },
          },
        };
      },
    });

    await manager.navigate("http://127.0.0.1:41000/orders", "research");

    // B08a: clearSpace invalidates old key -> TWO consecutive retries BOTH return IDEMPOTENCY_SESSION_CHANGED (never re-execute on 2nd retry!)
    const ok1 = await manager.act({
      spaceId: "research",
      idempotencyKey: "b08-clear-k",
      steps: [{ type: "click", selector: "#btn-a" }],
    });
    expect(ok1.ok).toBe(true);
    expect(h.mousePressedBySpace.get("research")).toBe(1);

    await manager.clearSpace("research");
    const retryAfterClear1 = await manager.act({
      spaceId: "research",
      idempotencyKey: "b08-clear-k",
      steps: [{ type: "click", selector: "#btn-a" }],
    });
    const retryAfterClear2 = await manager.act({
      spaceId: "research",
      idempotencyKey: "b08-clear-k",
      steps: [{ type: "click", selector: "#btn-a" }],
    });
    expect(retryAfterClear1.ok).toBe(false);
    expect(retryAfterClear1.error).toContain("IDEMPOTENCY_SESSION_CHANGED");
    expect(retryAfterClear2.ok).toBe(false);
    expect(retryAfterClear2.error).toContain("IDEMPOTENCY_SESSION_CHANGED");
    expect(h.mousePressedBySpace.get("research")).toBe(1);

    // B08a (human takeover -> handback session epoch change -> 2 consecutive retries BOTH fail)
    const ok2 = await manager.act({
      spaceId: "research",
      idempotencyKey: "b08-takeover-k",
      steps: [{ type: "click", selector: "#btn-b" }],
    });
    expect(ok2.ok).toBe(true);
    expect(h.mousePressedBySpace.get("research")).toBe(2);

    await manager.setControlMode("human", "人工换号", "research");
    await manager.setControlMode("ai", undefined, "research");
    const retryAfterTakeover1 = await manager.act({
      spaceId: "research",
      idempotencyKey: "b08-takeover-k",
      steps: [{ type: "click", selector: "#btn-b" }],
    });
    const retryAfterTakeover2 = await manager.act({
      spaceId: "research",
      idempotencyKey: "b08-takeover-k",
      steps: [{ type: "click", selector: "#btn-b" }],
    });
    expect(retryAfterTakeover1.ok).toBe(false);
    expect(retryAfterTakeover1.error).toContain("IDEMPOTENCY_SESSION_CHANGED");
    expect(retryAfterTakeover2.ok).toBe(false);
    expect(retryAfterTakeover2.error).toContain("IDEMPOTENCY_SESSION_CHANGED");
    expect(h.mousePressedBySpace.get("research")).toBe(2);

    // B08b: delayed importCookies freezes space so concurrent act cannot slip in
    const importPromise = manager.importCookies({
      spaceId: "research",
      url: "https://example.com",
      cookies: [{ name: "sid", value: "tok-v2", domain: "example.com" }],
    });
    await vi.waitFor(() => expect(typeof releaseCookieSet).toBe("function"));
    expect(manager.getState().spaces.find((s) => s.spaceId === "research")?.controlMode).toBe("human");
    const slipAct = await manager.act({
      spaceId: "research",
      steps: [{ type: "click", selector: "#slip-in" }],
    });
    expect(slipAct.ok).toBe(false);
    expect(slipAct.humanRequired?.reason).toBe("human_takeover");
    expect(h.mousePressedBySpace.get("research")).toBe(2);
    releaseCookieSet();
    const importRes = await importPromise;
    expect(importRes.ok).toBe(true);

    // B09: uncertain click tombstone MUST survive > 1,000 normal idempotent acts (eviction immunity)
    uncertainClickMode = true;
    const clicksBeforeUncertain = h.mousePressedBySpace.get("research") ?? 0;
    const uFirst = await manager.act({
      spaceId: "research",
      idempotencyKey: "b09-uncertain-survivor",
      steps: [{ type: "click", selector: "#btn-uncertain" }],
    });
    expect(uFirst.ok).toBe(false);
    expect(uFirst.error).toContain("UNCERTAIN_STEP_OUTCOME");
    expect(h.mousePressedBySpace.get("research")).toBe(clicksBeforeUncertain + 1);
    uncertainClickMode = false;

    for (let i = 0; i < 1_005; i++) {
      const filler = await manager.act({
        spaceId: "social",
        idempotencyKey: `b09-filler-${i}`,
        steps: [{ type: "wait", ms: 0 }],
      });
      expect(filler.ok).toBe(true);
    }

    const uRetryAfterFlood = await manager.act({
      spaceId: "research",
      idempotencyKey: "b09-uncertain-survivor",
      steps: [{ type: "click", selector: "#btn-uncertain" }],
    });
    expect(uRetryAfterFlood.ok).toBe(false);
    expect(uRetryAfterFlood.error).toContain("UNCERTAIN_STEP_OUTCOME");
    expect(h.mousePressedBySpace.get("research")).toBe(clicksBeforeUncertain + 1);

    // N05: explicit subtask idempotencyKey reused with taskId changed from t1 -> t2 returns taskId === "t2"
    const n05First = await manager.act({
      tasks: [{ taskId: "t1", spaceId: "dev", idempotencyKey: "n05-explicit-k", steps: [{ type: "wait", ms: 0 }] }],
    });
    expect(n05First.ok).toBe(true);
    expect(n05First.tasks?.[0]?.taskId).toBe("t1");

    const n05Second = await manager.act({
      tasks: [{ taskId: "t2", spaceId: "dev", idempotencyKey: "n05-explicit-k", steps: [{ type: "wait", ms: 0 }] }],
    });
    expect(n05Second.ok).toBe(true);
    expect(n05Second.tasks?.[0]?.deduplicated).toBe(true);
    expect(n05Second.tasks?.[0]?.taskId).toBe("t2");
  }, 15_000);

  it("WIN-PROD-P1-01 / N01 / N02 / N03: re-enables Page.enable before navigate after handback, broadcasts running stepIndex 0->1, and deduplicates slow cold createView with background mount(0)+hidden", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    const timeline: string[] = [];
    const emittedStates: BrowserPanelState[] = [];
    let socialCreateCount = 0;
    let releaseSocialCreate!: () => void;

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      onStateChange: (st) => {
        emittedStates.push(structuredClone(st));
      },
      createView: async (space) => {
        if (space.spaceId === "social") {
          socialCreateCount += 1;
          await new Promise<void>((r) => {
            releaseSocialCreate = r;
          });
        }
        const base = h.createView(space);
        const baseDbg = base.webContents.debugger!;
        const origLoadUrl = base.webContents.loadURL;
        return {
          ...base,
          webContents: {
            ...base.webContents,
            debugger: {
              ...baseDbg,
              sendCommand: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
                if (space.spaceId === "research" && method === "Page.enable") {
                  timeline.push("Page.enable");
                }
                return baseDbg.sendCommand<T>(method, params);
              },
            },
            loadURL: async (url: string) => {
              if (space.spaceId === "research") timeline.push(`loadURL:${url}`);
              return origLoadUrl(url);
            },
          },
        };
      },
    });

    // WIN-PROD-P1-01 / N03: takeover -> handback -> first-step navigate MUST run Page.enable BEFORE loadURL
    await manager.navigate("http://127.0.0.1:41000/start", "research");
    await manager.setControlMode("human", "核验", "research");
    timeline.length = 0;
    await manager.setControlMode("ai", undefined, "research");
    const navRes = await manager.act({
      spaceId: "research",
      steps: [{ type: "navigate", url: "http://127.0.0.1:41000/after-handback" }],
    });
    expect(navRes.ok).toBe(true);
    const pageEnableIdx = timeline.indexOf("Page.enable");
    const loadUrlIdx = timeline.indexOf("loadURL:http://127.0.0.1:41000/after-handback");
    expect(pageEnableIdx).toBeGreaterThanOrEqual(0);
    expect(loadUrlIdx).toBeGreaterThan(pageEnableIdx);

    // N01: two consecutive wait steps genuinely broadcast running + stepIndex 0 -> 1
    emittedStates.length = 0;
    const waitRes = await manager.act({
      spaceId: "research",
      steps: [
        { type: "wait", ms: 5 },
        { type: "wait", ms: 5 },
      ],
    });
    expect(waitRes.ok).toBe(true);
    const runningStepIndices = emittedStates
      .map((s) => s.spaces.find((sp) => sp.spaceId === "research")?.activity)
      .filter((a) => a?.status === "running")
      .map((a) => a?.stepIndex);
    expect(runningStepIndices).toContain(0);
    expect(runningStepIndices).toContain(1);
    expect(runningStepIndices.indexOf(0)).toBeLessThan(runningStepIndices.indexOf(1));

    // N02: concurrent inspect on cold background space deduplicates createView and mounts at index 0 + hidden
    const p1 = manager.inspect({ spaceId: "social" });
    const p2 = manager.inspect({ spaceId: "social" });
    await vi.waitFor(() => expect(typeof releaseSocialCreate).toBe("function"));
    expect(socialCreateCount).toBe(1);
    releaseSocialCreate();
    const [s1, s2] = await Promise.all([p1, p2]);
    expect(s1.ok).toBe(true);
    expect(s2.ok).toBe(true);
    expect(socialCreateCount).toBe(1);
    expect(h.viewVisibility.get("social")).toBe(false);
    expect(h.addChildCalls.some((c) => c.index === 0)).toBe(true);
  });

  it("R2-1: stopAllSpaces during clearSpace / importCookies keeps spaces locked in human after completion, and setControlMode('ai') cannot unlock mid-import", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let releaseClear!: () => void;
    let releaseCookieSet!: () => void;

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: h.createView,
      clearPartitionStorage: async () => {
        await new Promise<void>((r) => {
          releaseClear = r;
        });
      },
      getSessionCookies: async () => ({
        set: async () => {
          await new Promise<void>((r) => {
            releaseCookieSet = r;
          });
        },
      }),
    });

    await manager.navigate("http://127.0.0.1:41000/r2-1", "research");
    await manager.navigate("http://127.0.0.1:41000/r2-1s", "social");

    // 1. clearSpace interrupted mid-flight by stopAllSpaces -> stays human after clearSpace resolves
    const clearPromise = manager.clearSpace("research");
    await vi.waitFor(() => expect(typeof releaseClear).toBe("function"));
    await manager.stopAllSpaces("清空期间急停");
    releaseClear();
    await clearPromise;

    expect(manager.getState().spaces.find((s) => s.spaceId === "research")?.controlMode).toBe("human");
    const blockedAfterClear = await manager.act({
      spaceId: "research",
      steps: [{ type: "click", selector: "#after-clear" }],
    });
    expect(blockedAfterClear.ok).toBe(false);
    expect(blockedAfterClear.controlMode).toBe("human");
    expect(h.mousePressedBySpace.get("research") ?? 0).toBe(0);

    // 2. importCookies in progress -> setControlMode("ai") cannot unlock early, and stopAllSpaces persists after import finishes
    await manager.setControlMode("ai", undefined, "social");
    const importPromise = manager.importCookies({
      spaceId: "social",
      url: "https://example.com",
      cookies: [{ name: "sid", value: "tok-1", domain: "example.com" }],
    });
    await vi.waitFor(() => expect(typeof releaseCookieSet).toBe("function"));

    const prematureUnlock = await manager.setControlMode("ai", undefined, "social");
    expect(prematureUnlock.spaces.find((s) => s.spaceId === "social")?.controlMode).toBe("human");
    const midImportAct = await manager.act({
      spaceId: "social",
      steps: [{ type: "click", selector: "#mid-import" }],
    });
    expect(midImportAct.ok).toBe(false);
    expect(h.mousePressedBySpace.get("social") ?? 0).toBe(0);

    await manager.stopAllSpaces("导 Cookie 期间急停");
    releaseCookieSet();
    await importPromise;

    expect(manager.getState().spaces.find((s) => s.spaceId === "social")?.controlMode).toBe("human");
    const blockedAfterImport = await manager.act({
      spaceId: "social",
      steps: [{ type: "click", selector: "#after-import" }],
    });
    expect(blockedAfterImport.ok).toBe(false);
    expect(blockedAfterImport.controlMode).toBe("human");
    expect(h.mousePressedBySpace.get("social") ?? 0).toBe(0);
  });

  it("R2-2: when queued task B times out behind running task A on the same space, task C still waits for A to finish (0 premature inputs)", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let releaseTaskA!: () => void;
    let taskAEntered = false;
    let taskAFinshed = false;
    let taskCCallsWhileARunning = 0;

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const base = h.createView(space);
        const baseDbg = base.webContents.debugger as MockDebuggerController;
        return {
          ...base,
          webContents: {
            ...base.webContents,
            debugger: {
              ...baseDbg,
              sendCommand: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
                if (method === "Input.dispatchKeyEvent" && params?.type === "rawKeyDown" && params?.key === "Enter") {
                  taskAEntered = true;
                  await new Promise<void>((r) => {
                    releaseTaskA = r;
                  });
                }
                if (method === "Input.dispatchMouseEvent" && params?.type === "mousePressed" && !taskAFinshed) {
                  taskCCallsWhileARunning += 1;
                }
                return baseDbg.sendCommand<T>(method, params);
              },
            },
          },
        };
      },
    });

    await manager.navigate("http://127.0.0.1:41000/r2-2", "research");

    const taskA = manager.act({ spaceId: "research", steps: [{ type: "press", key: "Enter" }] });
    await vi.waitFor(() => expect(taskAEntered).toBe(true));

    // Task B queues behind A and times out quickly
    const taskB = await manager.act(
      { spaceId: "research", steps: [{ type: "click", selector: "#btn-b" }] },
      { timeoutMs: 40 },
    );
    expect(taskB.ok).toBe(false);

    // Task C submitted immediately after B timed out MUST wait behind still-running A!
    const taskC = manager.act({ spaceId: "research", steps: [{ type: "click", selector: "#btn-c" }] });
    await new Promise((r) => setTimeout(r, 60));
    expect(taskCCallsWhileARunning).toBe(0);
    expect(h.mousePressedBySpace.get("research") ?? 0).toBe(0);

    taskAFinshed = true;
    releaseTaskA();
    const [resA, resC] = await Promise.all([taskA, taskC]);
    expect(resA.ok).toBe(true);
    expect(resC.ok).toBe(true);
    expect(taskCCallsWhileARunning).toBe(0);
    expect(h.mousePressedBySpace.get("research")).toBe(1);
  });

  it("R2-3: rawKeyDown followed by keyUp error forbids second rawKeyDown on same key; click triggering Page.fileChooserOpened forbids second mousePressed after handback", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let failKeyUpOnce = true;
    let triggerFileChooserOnClick = false;
    let enterRawKeyDownCount = 0;

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const base = h.createView(space);
        const baseDbg = base.webContents.debugger as MockDebuggerController;
        return {
          ...base,
          webContents: {
            ...base.webContents,
            debugger: {
              ...baseDbg,
              sendCommand: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
                if (method === "Input.dispatchKeyEvent" && params?.key === "Enter") {
                  if (params?.type === "rawKeyDown") {
                    enterRawKeyDownCount += 1;
                  } else if (params?.type === "keyUp" && failKeyUpOnce) {
                    failKeyUpOnce = false;
                    throw new Error("debugger keyUp crashed");
                  }
                }
                const res = await baseDbg.sendCommand<T>(method, params);
                if (triggerFileChooserOnClick && method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") {
                  baseDbg.__emitMessage("Page.fileChooserOpened", { mode: "selectSingle" });
                }
                return res;
              },
            },
          },
        };
      },
    });

    await manager.navigate("http://127.0.0.1:41000/r2-3", "research");

    // 1. rawKeyDown succeeds, keyUp throws -> uncertain tombstone -> retry with same key MUST NOT send 2nd rawKeyDown
    const p1 = await manager.act({
      spaceId: "research",
      idempotencyKey: "r2-3-enter-k",
      steps: [{ type: "press", key: "Enter" }],
    });
    expect(p1.ok).toBe(false);
    expect(p1.error).toContain("UNCERTAIN_STEP_OUTCOME");
    expect(enterRawKeyDownCount).toBe(1);

    const p2 = await manager.act({
      spaceId: "research",
      idempotencyKey: "r2-3-enter-k",
      steps: [{ type: "press", key: "Enter" }],
    });
    expect(p2.ok).toBe(false);
    expect(p2.error).toContain("UNCERTAIN_STEP_OUTCOME");
    expect(enterRawKeyDownCount).toBe(1);

    // 2. Click triggers Page.fileChooserOpened -> human lock -> handback to AI -> retry same key MUST NOT send 2nd mousePressed
    triggerFileChooserOnClick = true;
    const c1 = await manager.act({
      spaceId: "research",
      idempotencyKey: "r2-3-chooser-k",
      steps: [{ type: "click", selector: "#upload-btn" }],
    });
    expect(c1.ok).toBe(false);
    expect(c1.humanRequired?.reason).toBe("file_picker_required");
    expect(h.mousePressedBySpace.get("research")).toBe(1);

    triggerFileChooserOnClick = false;
    await manager.setControlMode("ai", undefined, "research");
    const c2 = await manager.act({
      spaceId: "research",
      idempotencyKey: "r2-3-chooser-k",
      steps: [{ type: "click", selector: "#upload-btn" }],
    });
    expect(c2.ok).toBe(false);
    expect(h.mousePressedBySpace.get("research")).toBe(1);
  });

  it("R2-4: completed write key survives >1000 normal keys and still reports IDEMPOTENCY_SESSION_CHANGED after takeover; concurrent cross-space same key returns IDEMPOTENCY_CONFLICT", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: h.createView,
    });

    await manager.navigate("http://127.0.0.1:41000/r2-4", "research");
    await manager.navigate("http://127.0.0.1:41000/r2-4s", "social");

    // 1. Successful write -> flood 1,001 distinct normal keys -> takeover & handback -> retry original key MUST report IDEMPOTENCY_SESSION_CHANGED (mousePressed stays 1!)
    const okWrite = await manager.act({
      spaceId: "research",
      idempotencyKey: "r2-4-completed-write",
      steps: [{ type: "click", selector: "#submit-order" }],
    });
    expect(okWrite.ok).toBe(true);
    expect(h.mousePressedBySpace.get("research")).toBe(1);

    for (let i = 0; i < 1_001; i++) {
      const filler = await manager.act({
        spaceId: "social",
        idempotencyKey: `r2-4-flood-${i}`,
        steps: [{ type: "wait", ms: 0 }],
      });
      expect(filler.ok).toBe(true);
    }

    await manager.setControlMode("human", "人工换号", "research");
    await manager.setControlMode("ai", undefined, "research");

    const retryAfterFloodAndTakeover = await manager.act({
      spaceId: "research",
      idempotencyKey: "r2-4-completed-write",
      steps: [{ type: "click", selector: "#submit-order" }],
    });
    expect(retryAfterFloodAndTakeover.ok).toBe(false);
    expect(retryAfterFloodAndTakeover.error).toContain("IDEMPOTENCY_SESSION_CHANGED");
    expect(h.mousePressedBySpace.get("research")).toBe(1);

    // 2. Two different spaces concurrently submitting the EXACT SAME idempotencyKey -> synchronous IDEMPOTENCY_CONFLICT
    const [rEast, rWest] = await Promise.all([
      manager.act({ spaceId: "research", idempotencyKey: "r2-4-concurrent-dup", steps: [{ type: "wait", ms: 20 }] }),
      manager.act({ spaceId: "social", idempotencyKey: "r2-4-concurrent-dup", steps: [{ type: "wait", ms: 20 }] }),
    ]);
    const okResults = [rEast, rWest].filter((r) => r.ok);
    const conflictResults = [rEast, rWest].filter((r) => !r.ok && String(r.error || "").includes("IDEMPOTENCY_CONFLICT"));
    expect(okResults).toHaveLength(1);
    expect(conflictResults).toHaveLength(1);
  }, 15_000);

  it("R2-5 & R2-6: takeover mid-replay security probe drops cached snapshot; scroll-revealed captcha & probe throw leak zero extractedText; captcha before screenshot calls capturePage 0 times", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let pauseReplayProbe = false;
    let releaseReplayProbe!: () => void;
    let showCaptchaOnProbe = false;
    let throwOnProbe = false;
    let flipCaptchaBeforeShot = false;
    let shotCalls = 0;

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const base = h.createView(space);
        const baseDbg = base.webContents.debugger as MockDebuggerController;
        const origExec = base.webContents.executeJavaScript;
        return {
          ...base,
          webContents: {
            ...base.webContents,
            debugger: {
              ...baseDbg,
              sendCommand: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
                if (flipCaptchaBeforeShot && method === "DOM.getDocument") {
                  showCaptchaOnProbe = true;
                }
                return baseDbg.sendCommand<T>(method, params);
              },
            },
            capturePage: async () => {
              shotCalls += 1;
              return { toDataURL: () => "data:image/png;base64,SENSITIVE_LEAK" };
            },
            executeJavaScript: async <T>(code: string): Promise<T> => {
              if (code.includes("LIMIT")) {
                return {
                  url: "http://127.0.0.1:41000/r2-5-6",
                  title: "Portal",
                  textExcerpt: "OLD_SECRET_SNAPSHOT_TEXT",
                  elements: [{ ref: "@e1", role: "button", tag: "button", name: "Next" }],
                } as T;
              }
              if (code.includes("collectMarkers")) {
                if (pauseReplayProbe) {
                  pauseReplayProbe = false;
                  await new Promise<void>((r) => {
                    releaseReplayProbe = r;
                  });
                }
                if (throwOnProbe) {
                  throw new Error("probe script failed");
                }
                return {
                  url: "http://127.0.0.1:41000/r2-5-6",
                  title: showCaptchaOnProbe ? "Verify human" : "Portal",
                  text: showCaptchaOnProbe ? "Verify you are human" : "Ready",
                  markers: showCaptchaOnProbe ? ["cf-turnstile"] : [],
                  hasPasswordInput: false,
                  hasOtpInput: false,
                  hasVisibleInput: false,
                } as T;
              }
              if (code.includes("scrollBy")) {
                showCaptchaOnProbe = true;
                return { ok: true } as T;
              }
              if (code.includes("visitRoots")) {
                return { found: true, text: "SENSITIVE_EXTRACTED_BODY_999" } as T;
              }
              return origExec<T>(code);
            },
          },
        };
      },
    });

    await manager.navigate("http://127.0.0.1:41000/r2-5-6", "research");

    // R2-5: cache replay interrupted by human takeover during async security probe -> human_required + NO old snapshot!
    const firstOk = await manager.act({
      spaceId: "research",
      idempotencyKey: "r2-5-cache-k",
      steps: [{ type: "wait", ms: 0 }],
    });
    expect(firstOk.ok).toBe(true);
    expect(firstOk.snapshot?.textExcerpt).toContain("OLD_SECRET_SNAPSHOT_TEXT");

    pauseReplayProbe = true;
    const replayPromise = manager.act({
      spaceId: "research",
      idempotencyKey: "r2-5-cache-k",
      steps: [{ type: "wait", ms: 0 }],
    });
    await vi.waitFor(() => expect(typeof releaseReplayProbe).toBe("function"));
    await manager.setControlMode("human", "回放中途接管", "research");
    releaseReplayProbe();

    const replayRes = await replayPromise;
    expect(replayRes.ok).toBe(false);
    expect(replayRes.controlMode).toBe("human");
    expect(replayRes.humanRequired?.reason).toBe("human_takeover");
    expect(replayRes.snapshot).toBeUndefined();
    expect(JSON.stringify(replayRes)).not.toContain("OLD_SECRET_SNAPSHOT_TEXT");

    // R2-6a: scroll reveals captcha -> subsequent extract blocked with 0 extractedText and 0 snapshot
    showCaptchaOnProbe = false;
    await manager.setControlMode("ai", undefined, "research");
    const scrollCaptcha = await manager.act({
      spaceId: "research",
      steps: [
        { type: "scroll", direction: "down", amount: 300 },
        { type: "extract" },
      ],
    });
    expect(scrollCaptcha.ok).toBe(false);
    expect(scrollCaptcha.humanRequired?.reason).toBe("captcha");
    expect(scrollCaptcha.receipts.every((r) => r.extractedText === undefined)).toBe(true);
    expect(scrollCaptcha.snapshot).toBeUndefined();
    expect(JSON.stringify(scrollCaptcha)).not.toContain("SENSITIVE_EXTRACTED_BODY_999");

    // R2-6b: security probe throws -> fail-closed, 0 extractedText, 0 snapshot
    showCaptchaOnProbe = false;
    await manager.setControlMode("ai", undefined, "research");
    throwOnProbe = true;
    const probeThrowRes = await manager.act({
      spaceId: "research",
      steps: [{ type: "extract" }],
    });
    throwOnProbe = false;
    expect(probeThrowRes.ok).toBe(false);
    expect(probeThrowRes.receipts.every((r) => r.extractedText === undefined)).toBe(true);
    expect(probeThrowRes.snapshot).toBeUndefined();
    expect(JSON.stringify(probeThrowRes)).not.toContain("SENSITIVE_EXTRACTED_BODY_999");

    // R2-6c: captcha appears AFTER DOM capture and BEFORE screenshot -> capturePage() MUST be called 0 times!
    shotCalls = 0;
    showCaptchaOnProbe = false;
    flipCaptchaBeforeShot = true;
    await manager.setControlMode("ai", undefined, "research");
    const preShotInspect = await manager.inspect({ spaceId: "research", includeScreenshot: true });
    flipCaptchaBeforeShot = false;
    expect(preShotInspect.ok).toBe(false);
    expect(preShotInspect.humanRequired?.reason).toBe("captcha");
    expect(preShotInspect.screenshotDataUrl).toBeUndefined();
    expect(shotCalls).toBe(0);
  });

  it("R2-7 & R2-8: blocks href swap, empty-name->named swap, pointer-events:none ancestor hit (TARGET_OCCLUDED), clear mismatch, focus-lost before Enter, and late 55ms fileChooserOpened lock", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    const win = new HappyWindow({ url: "http://127.0.0.1:41000/r2-7-8" });
    const rect = { left: 20, top: 20, width: 120, height: 32, right: 140, bottom: 52, x: 20, y: 20, toJSON: () => ({}) };
    (win.HTMLElement.prototype as unknown as { getBoundingClientRect: () => typeof rect }).getBoundingClientRect = () => rect;
    (win.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};

    win.document.body.innerHTML = [
      '<a id="x" href="/order-a">查看详情</a>',
      '<button id="icon-btn"></button>',
      '<button id="parent-btn"><span id="child-pe-none">子文案</span></button>',
      '<input id="qty" type="text" value="1234" />',
      '<input id="note" type="text" value="" />',
      '<button id="side-btn">旁边按钮</button>',
      '<button id="late-fc-btn">普通提交</button>',
    ].join("");

    let currentHitElement: unknown = null;
    (win.document as unknown as { elementFromPoint: () => unknown }).elementFromPoint = () => currentHitElement;

    let clearMismatchMode = false;
    let jumpFocusToSideBtn = false;
    let emitLateFileChooser = false;
    let parentBtnClickCount = 0;
    let sideBtnEnterCount = 0;
    let activeDbg!: MockDebuggerController;

    win.document.getElementById("parent-btn")!.addEventListener("click", () => {
      parentBtnClickCount += 1;
    });
    win.document.getElementById("side-btn")!.addEventListener("keydown", (ev: unknown) => {
      if ((ev as { key?: string }).key === "Enter") sideBtnEnterCount += 1;
    });

    try {
      const manager = new BrowserEngineManager({
        dataDir,
        getMainWindow: () => h.mainWindow,
        createView: (space) => {
          const base = h.createView(space);
          const baseDbg = base.webContents.debugger as MockDebuggerController;
          activeDbg = baseDbg;
          return {
            ...base,
            webContents: {
              ...base.webContents,
              getURL: () => win.location.href,
              getTitle: () => "R2-7-8 Lab",
              debugger: {
                ...baseDbg,
                sendCommand: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
                  const res = await baseDbg.sendCommand<T>(method, params);
                  if (method === "Input.insertText" && typeof params?.text === "string") {
                    const qty = win.document.getElementById("qty") as unknown as { value: string; focus: () => void };
                    const note = win.document.getElementById("note") as unknown as { value: string; focus: () => void };
                    if (clearMismatchMode) {
                      qty.value = "1234";
                    } else if (jumpFocusToSideBtn) {
                      note.value = params.text;
                      (win.document.getElementById("side-btn") as unknown as { focus: () => void }).focus();
                    }
                  }
                  if (method === "Input.dispatchKeyEvent" && params?.type === "rawKeyDown" && params?.key === "Enter") {
                    const ae = win.document.activeElement;
                    if (ae) ae.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
                  }
                  if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased" && emitLateFileChooser) {
                    const btn = win.document.getElementById("late-fc-btn")!;
                    btn.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
                    setTimeout(() => {
                      baseDbg.__emitMessage("Page.fileChooserOpened", { mode: "selectSingle" });
                    }, 55);
                  }
                  return res;
                },
              },
              executeJavaScript: async <T>(code: string): Promise<T> => {
                return win.eval(code) as T;
              },
            },
          };
        },
      });

      const snap = await manager.inspect({ spaceId: "research" });
      expect(snap.ok).toBe(true);
      const linkRef = snap.elements.find((e) => e.tag === "a")!.ref;
      const iconBtnRef = snap.elements.find((e) => e.tag === "button" && e.name === "")!.ref;

      // R2-7a: <a id="x"> mutates href -> old @eN MUST be rejected with 0 clicks
      const linkEl = win.document.getElementById("x")!;
      currentHitElement = linkEl;
      linkEl.setAttribute("href", "/order-b");
      const hrefSwapRes = await manager.act({ spaceId: "research", steps: [{ type: "click", ref: linkRef }] });
      expect(hrefSwapRes.ok).toBe(false);
      expect(hrefSwapRes.error).toContain("TARGET_CONTEXT_CHANGED");
      expect(h.mousePressedBySpace.get("research") ?? 0).toBe(0);

      // R2-7b: button with empty name="" gains new text -> old @eN MUST be rejected with 0 clicks
      const iconBtn = win.document.getElementById("icon-btn")!;
      currentHitElement = iconBtn;
      iconBtn.textContent = "删除全部";
      const emptyNameSwapRes = await manager.act({ spaceId: "research", steps: [{ type: "click", ref: iconBtnRef }] });
      expect(emptyNameSwapRes.ok).toBe(false);
      expect(emptyNameSwapRes.error).toContain("TARGET_CONTEXT_CHANGED");
      expect(h.mousePressedBySpace.get("research") ?? 0).toBe(0);

      // R2-7c: targeting pointer-events:none child whose elementFromPoint hits parent button -> TARGET_OCCLUDED BEFORE mousePressed (0 clicks!)
      currentHitElement = win.document.getElementById("parent-btn");
      const occludedRes = await manager.act({
        spaceId: "research",
        steps: [{ type: "click", selector: "#child-pe-none" }],
      });
      expect(occludedRes.ok).toBe(false);
      expect(occludedRes.error).toContain("TARGET_OCCLUDED");
      expect(h.mousePressedBySpace.get("research") ?? 0).toBe(0);
      expect(parentBtnClickCount).toBe(0);

      // R2-8a: clear:true writes "12" but readback is "1234" -> TYPE_NO_EFFECT and 0 Enter keys
      const qtyEl = win.document.getElementById("qty") as unknown as { focus: () => void };
      currentHitElement = qtyEl;
      qtyEl.focus();
      clearMismatchMode = true;
      const clearFailRes = await manager.act({
        spaceId: "research",
        steps: [{ type: "type", selector: "#qty", text: "12", clear: true, pressEnter: true }],
      });
      clearMismatchMode = false;
      expect(clearFailRes.ok).toBe(false);
      expect(clearFailRes.error).toContain("TYPE_NO_EFFECT");
      expect(h.cdpCommands.filter((c) => c.method === "Input.dispatchKeyEvent" && c.params?.key === "Enter")).toHaveLength(0);

      // R2-8b: focus moves to sibling #side-btn after text insert -> TYPE_FOCUS_LOST_BEFORE_ENTER and 0 Enter sent to #side-btn!
      const noteEl = win.document.getElementById("note") as unknown as { focus: () => void };
      currentHitElement = noteEl;
      noteEl.focus();
      jumpFocusToSideBtn = true;
      const focusLostRes = await manager.act({
        spaceId: "research",
        steps: [{ type: "type", selector: "#note", text: "售后核销", pressEnter: true }],
      });
      jumpFocusToSideBtn = false;
      expect(focusLostRes.ok).toBe(false);
      expect(focusLostRes.error).toContain("TYPE_FOCUS_LOST_BEFORE_ENTER");
      expect(sideBtnEnterCount).toBe(0);
      expect(h.cdpCommands.filter((c) => c.method === "Input.dispatchKeyEvent" && c.params?.key === "Enter")).toHaveLength(0);

      // R2-8c: late 55ms Page.fileChooserOpened after click settles MUST immediately lock space into human mode!
      currentHitElement = win.document.getElementById("late-fc-btn");
      emitLateFileChooser = true;
      await manager.act({
        spaceId: "research",
        steps: [{ type: "click", selector: "#late-fc-btn" }],
      });
      emitLateFileChooser = false;
      await vi.waitFor(() => {
        expect(manager.getState().spaces.find((s) => s.spaceId === "research")?.controlMode).toBe("human");
      });
      expect(manager.getState().spaces.find((s) => s.spaceId === "research")?.humanRequired?.reason).toBe("file_picker_required");
      expect(activeDbg.isAttached()).toBe(false);
    } finally {
      await win.close();
    }
  });

  it("R2-9 & Section 5: cold human space stays debugger-detached on first open; Page.enable failure blocks loadURL; panel navigate aborts in-flight AI press on old page", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    let failPageEnableOnSocial = false;
    let socialLoadUrlCalls = 0;

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: (space) => {
        const base = h.createView(space);
        const baseDbg = base.webContents.debugger as MockDebuggerController;
        const origLoad = base.webContents.loadURL;
        return {
          ...base,
          webContents: {
            ...base.webContents,
            debugger: {
              ...baseDbg,
              sendCommand: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
                if (space.spaceId === "social" && method === "Page.enable" && failPageEnableOnSocial) {
                  throw new Error("Page.enable failed");
                }
                return baseDbg.sendCommand<T>(method, params);
              },
            },
            loadURL: async (url: string) => {
              if (space.spaceId === "social") socialLoadUrlCalls += 1;
              return origLoad(url);
            },
          },
        };
      },
    });

    // Section 5a: stopAllSpaces BEFORE cold space "dev" is ever opened -> opening "dev" keeps debugger detached!
    await manager.stopAllSpaces("冷态急停");
    await manager.switchSpace("dev");
    await manager.attach({ x: 0, y: 0, width: 640, height: 480 });
    expect(manager.getState().spaces.find((s) => s.spaceId === "dev")?.controlMode).toBe("human");
    expect(h.debuggersBySpace.get("dev")?.isAttached()).toBe(false);

    // Section 5b: Page.enable failure -> executeNavigationStep MUST NOT call loadURL!
    await manager.setControlMode("ai", undefined, "social");
    await manager.navigate("http://127.0.0.1:41000/init", "social");
    await manager.setControlMode("human", "pause", "social");
    await manager.setControlMode("ai", undefined, "social");
    socialLoadUrlCalls = 0;
    failPageEnableOnSocial = true;
    const navFail = await manager.act({
      spaceId: "social",
      steps: [{ type: "navigate", url: "http://127.0.0.1:41000/must-not-load" }],
    });
    failPageEnableOnSocial = false;
    expect(navFail.ok).toBe(false);
    expect(socialLoadUrlCalls).toBe(0);

    // R2-9: AI task running [wait, press("Enter")] on page A; user calls manager.navigate to page B mid-wait -> Enter MUST NOT fire on page B!
    await manager.setControlMode("ai", undefined, "research");
    await manager.navigate("http://127.0.0.1:41000/page-a", "research");
    const aiTask = manager.act({
      spaceId: "research",
      steps: [
        { type: "wait", ms: 400 },
        { type: "press", key: "Enter" },
      ],
    });
    await new Promise((r) => setTimeout(r, 30));
    await manager.navigate("http://127.0.0.1:41000/page-b", "research");
    const aiRes = await aiTask;
    expect(aiRes.ok).toBe(false);
    expect(
      h.cdpCommands.filter((c) => c.spaceId === "research" && c.method === "Input.dispatchKeyEvent" && c.params?.key === "Enter"),
    ).toHaveLength(0);
  });
});

describe("cookieImporter & bridge", () => {
  it("filters to single-site cookies, rejects blacklisted domains, and stores zero plaintext values in audit log", async () => {
    const dataDir = await makeTempDir();
    const setCalls: CookieSetDetails[] = [];

    const okRes = await importCookiesForSpace(
      {
        spaceId: "dev",
        url: "https://gist.github.com/octocat",
        source: "extension",
        cookies: [
          { name: "user_session", value: "SECRET_GH_COOKIE_VALUE_XYZ", domain: ".github.com" },
          { name: "other_site", value: "OTHER_SITE_SECRET", domain: ".google.com" },
          { name: "vault_key", value: "VAULT_SECRET", domain: ".1password.com" },
        ],
      },
      {
        dataDir,
        getSessionCookies: async () => ({
          set: async (details) => {
            setCalls.push(details);
          },
        }),
      },
    );

    expect(okRes.ok).toBe(true);
    expect(okRes.imported).toBe(1);
    expect(okRes.skipped).toBe(2);
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0]?.name).toBe("user_session");

    const blockedRes = await importCookiesForSpace(
      {
        spaceId: "dev",
        url: "https://www.alipay.com/",
        source: "paste",
        cookies: [{ name: "ALIPAYJSESSIONID", value: "PAY_SECRET_123", domain: ".alipay.com" }],
      },
      {
        dataDir,
        getSessionCookies: async () => ({ set: async () => {} }),
      },
    );
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.blockedReason).toBe("payment_blocked");

    const audit = await readCookieAuditLog(dataDir);
    expect(audit).toHaveLength(2);
    const serializedAudit = JSON.stringify(audit);
    expect(serializedAudit).not.toContain("SECRET_GH_COOKIE_VALUE_XYZ");
    expect(serializedAudit).not.toContain("PAY_SECRET_123");
    expect(serializedAudit).not.toContain("OTHER_SITE_SECRET");

    const parsedHeader = parsePastedCookies(
      "Cookie: theme=dark; logged_in=yes",
      "https://github.com/settings",
    );
    expect(parsedHeader).toHaveLength(2);
    expect(parsedHeader[0]).toMatchObject({ name: "theme", value: "dark", domain: "github.com" });
  });

  it("exposes authenticated local HTTP bridge for Chrome extension", async () => {
    const dataDir = await makeTempDir();
    const manager = new BrowserEngineManager({
      dataDir,
      getSessionCookies: async () => ({ set: async () => {} }),
    });
    const bridge = await startCookieBridgeServer({
      getSpaces: () => manager.getState().spaces,
      importCookies: (req) => manager.importCookies(req),
    });

    try {
      const unauth = await fetch(`${bridge.url}/spaces`);
      expect(unauth.status).toBe(401);

      const okRes = await fetch(`${bridge.url}/import`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bridge.token}`,
          origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
        },
        body: JSON.stringify({
          spaceId: "research",
          url: "https://github.com/explore",
          cookies: [{ name: "dotcom_user", value: "alice", domain: ".github.com" }],
        }),
      });
      expect(okRes.status).toBe(200);
      const body = (await okRes.json()) as { ok: boolean; imported: number };
      expect(body.ok).toBe(true);
      expect(body.imported).toBe(1);
    } finally {
      await bridge.stop();
    }
  });
});

describe("BrowserWsClient", () => {
  it("registers with kernel WS and handles browser:request frames", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    h.capturesBySpace.set("research", {
      url: "https://github.com/trending",
      title: "Trending",
      textExcerpt: "Repositories",
      elements: [{ ref: "@1", role: "link", tag: "a", name: "Explore" }],
    });

    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: h.createView,
    });

    const sentFrames: Array<Record<string, unknown>> = [];
    let fakeSocket!: BrowserRelaySocket;

    const client = new BrowserWsClient({
      dataDir,
      defaultOrigin: "http://127.0.0.1:18940",
      target: manager,
      clientId: "desktop-test-1",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ticket: "ticket-abc" }), { status: 200 })) as typeof fetch,
      createSocket: () => {
        fakeSocket = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: (data: string) => {
            sentFrames.push(JSON.parse(data) as Record<string, unknown>);
          },
          close: () => {
            fakeSocket.readyState = 3;
          },
        };
        queueMicrotask(() => fakeSocket.onopen?.());
        return fakeSocket;
      },
    });

    const conn = await client.connect({ token: "test-token" });
    expect(conn.connected).toBe(true);
    expect(sentFrames[0]).toMatchObject({
      type: "browser:register",
      clientId: "desktop-test-1",
    });

    fakeSocket.onmessage?.({
      data: JSON.stringify({
        type: "browser:request",
        requestId: "req-1",
        action: "inspect",
        payload: { spaceId: "research", mode: "full" },
      }),
    });

    await new Promise((r) => setTimeout(r, 25));
    const reply = sentFrames.find((f) => f.type === "browser:response" && f.requestId === "req-1");
    expect(reply).toMatchObject({ type: "browser:response", requestId: "req-1", ok: true });
    client.stop();
  });

  it("clears stale explicitToken when connect(overrides) omits token and registerBrowserIpcHandlers initiates auto-connect safely", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: h.createView,
    });

    const authHeaders: Array<string | null> = [];
    const client = new BrowserWsClient({
      dataDir,
      defaultOrigin: "http://127.0.0.1:18940",
      target: manager,
      clientId: "desktop-token-reset",
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        authHeaders.push(headers.get("authorization"));
        return new Response(JSON.stringify({ ticket: "ticket-1" }), { status: 200 });
      }) as typeof fetch,
      createSocket: () => {
        const sock: BrowserRelaySocket = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: () => {},
          close: () => {
            sock.readyState = 3;
          },
        };
        queueMicrotask(() => sock.onopen?.());
        return sock;
      },
    });

    await client.connect({ origin: "http://127.0.0.1:18940", token: "remote-node-token" });
    await client.connect({ origin: "http://127.0.0.1:18940" });
    expect(authHeaders).toEqual(["Bearer remote-node-token", null]);

    // Non-loopback remote origin must NEVER leak local desktop caller token when explicit token is omitted (R2-B05)
    await writeFile(
      join(dataDir, "auth.json"),
      JSON.stringify({ activeTokens: ["local-desktop-secret-token"], revokedTokens: [] }),
    );
    await client.connect({ origin: "http://127.0.0.1:18940" });
    await client.connect({ origin: "https://remote-node.example.com" });
    expect(authHeaders[2]).toBe("Bearer local-desktop-secret-token");
    expect(authHeaders[3]).toBeNull();
    client.stop();

    const ipcHandles = new Map<string, (...args: unknown[]) => unknown>();
    const registeredManager = registerBrowserIpcHandlers({
      autoConnect: true,
      ipcMain: {
        handle: (channel, fn) => {
          ipcHandles.set(channel, fn as (...args: unknown[]) => unknown);
        },
        removeHandler: (channel) => {
          ipcHandles.delete(channel);
        },
      },
      trusted: () => {},
      getMainWindow: () => h.mainWindow,
      dataDir,
      origin: "http://127.0.0.1:1",
    });
    expect(ipcHandles.has("syn:browser-nav-action")).toBe(true);
    await registeredManager.dispose();
  });

  it("N04: marks both truncatedDom & truncatedScreenshot when trimming oversized screenshot and bounds oversized state frame <= 512 KiB", () => {
    const respStr = serializeBoundedWsResponse({
      type: "browser:response",
      requestId: "req-shot-only",
      ok: true,
      result: {
        ok: true,
        spaceId: "research",
        elements: [{ ref: "@e1", role: "button", tag: "button", name: "OK" }],
        textExcerpt: "Short text",
        screenshotDataUrl: `data:image/png;base64,${"S".repeat(600_000)}`,
      },
    });
    expect(Buffer.byteLength(respStr, "utf8")).toBeLessThanOrEqual(512 * 1024);
    const parsedResp = JSON.parse(respStr) as {
      result: { truncatedDom?: boolean; truncatedScreenshot?: boolean; screenshotDataUrl?: string };
    };
    expect(parsedResp.result.screenshotDataUrl).toBeUndefined();
    expect(parsedResp.result.truncatedDom).toBe(true);
    expect(parsedResp.result.truncatedScreenshot).toBe(true);

    const hugeUrl = `https://example.com/${"u".repeat(600_000)}`;
    const stateStr = serializeBoundedWsStateFrame({
      type: "browser:state",
      clientId: "desktop-n04",
      state: {
        activeSpaceId: "research",
        spaces: [
          {
            spaceId: "research",
            name: "调研",
            partition: "persist:syn-space-research",
            createdAt: "2026-12-16T00:00:00.000Z",
            updatedAt: "2026-12-16T00:00:00.000Z",
            currentUrl: hugeUrl,
          },
        ],
        url: hugeUrl,
        title: "Huge",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        controlMode: "ai",
        overlayHidden: false,
        connectedRelay: true,
      },
    });
    expect(Buffer.byteLength(stateStr, "utf8")).toBeLessThanOrEqual(512 * 1024);
  });

  it("B10 & N08: switching origin mid-ticket-fetch prevents cross-node ticket leak and handshake timeout closes socket immediately", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: h.createView,
    });

    // B10: slow ticket fetch on origin A superseded by connect() to origin B
    let resolveOriginATicket!: (res: Response) => void;
    const openedWsUrls: string[] = [];
    const client = new BrowserWsClient({
      dataDir,
      defaultOrigin: "http://127.0.0.1:18940",
      target: manager,
      clientId: "desktop-b10-gen",
      fetchImpl: (async (url: RequestInfo | URL) => {
        const u = String(url);
        if (u.startsWith("http://127.0.0.1:18940")) {
          return new Promise<Response>((resolve) => {
            resolveOriginATicket = resolve;
          });
        }
        return new Response(JSON.stringify({ ticket: "ticket-origin-b" }), { status: 200 });
      }) as typeof fetch,
      createSocket: (wsUrl: string) => {
        openedWsUrls.push(wsUrl);
        const sock: BrowserRelaySocket = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: () => {},
          close: () => {
            sock.readyState = 3;
          },
        };
        queueMicrotask(() => sock.onopen?.());
        return sock;
      },
    });

    const pOriginA = client.connect({ origin: "http://127.0.0.1:18940", token: "tok-a" });
    await vi.waitFor(() => expect(typeof resolveOriginATicket).toBe("function"));

    const resOriginB = await client.connect({ origin: "https://remote.example.test:18940", token: "tok-b" });
    expect(resOriginB.connected).toBe(true);

    resolveOriginATicket(new Response(JSON.stringify({ ticket: "ticket-origin-a-stale" }), { status: 200 }));
    const resOriginA = await pOriginA;
    expect(resOriginA.connected).toBe(false);
    expect(resOriginA.error).toContain("superseded");
    expect(openedWsUrls).toHaveLength(1);
    expect(openedWsUrls[0]).toContain("remote.example.test");
    expect(openedWsUrls[0]).toContain("ticket-origin-b");
    expect(openedWsUrls[0]).not.toContain("ticket-origin-a-stale");
    client.stop();

    // N08: handshake timeout closes hanging socket immediately
    vi.useFakeTimers();
    try {
      let closeCalls = 0;
      const hangClient = new BrowserWsClient({
        dataDir,
        defaultOrigin: "http://127.0.0.1:18940",
        target: manager,
        clientId: "desktop-n08-timeout",
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ticket: "ticket-hang" }), { status: 200 })) as typeof fetch,
        createSocket: () => ({
          readyState: 0,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: () => {},
          close: () => {
            closeCalls += 1;
          },
        }),
      });

      const hangPromise = hangClient.connect({ token: "tok-hang" });
      await vi.advanceTimersByTimeAsync(5_050);
      const hangRes = await hangPromise;
      expect(hangRes.connected).toBe(false);
      expect(hangRes.error).toContain("超时");
      expect(closeCalls).toBeGreaterThanOrEqual(1);
      hangClient.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("R2-10: delayed origin-A ticket superseded by connected origin-B never schedules stale reconnect after >1.2s and keeps single healthy relay connection", async () => {
    const dataDir = await makeTempDir();
    const h = createMockHarness();
    h.capturesBySpace.set("research", {
      url: "http://127.0.0.1:41000/healthy",
      title: "Healthy",
      textExcerpt: "OK",
      elements: [],
    });
    const manager = new BrowserEngineManager({
      dataDir,
      getMainWindow: () => h.mainWindow,
      createView: h.createView,
    });
    const relay = new BrowserControlRelay({ defaultTimeoutMs: 1_500 });

    let rejectOriginATicket!: (err: Error) => void;
    let openedBCount = 0;

    const client = new BrowserWsClient({
      dataDir,
      defaultOrigin: "http://127.0.0.1:18940",
      target: manager,
      clientId: "desktop-r2-10",
      fetchImpl: (async (url: RequestInfo | URL) => {
        const u = String(url);
        if (u.startsWith("http://127.0.0.1:18940")) {
          return new Promise<Response>((_resolve, reject) => {
            rejectOriginATicket = reject;
          });
        }
        return new Response(JSON.stringify({ ticket: "ticket-b-valid" }), { status: 200 });
      }) as typeof fetch,
      createSocket: (wsUrl: string) => {
        if (wsUrl.includes("18941")) openedBCount += 1;
        const mockServerWs = { readyState: WebSocket.OPEN } as unknown as WebSocket;
        const sock: BrowserRelaySocket = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: (data: string) => {
            const parsed = JSON.parse(data) as unknown;
            relay.handleMessage(mockServerWs, parsed, (_ws, serverFrame) => {
              queueMicrotask(() => {
                sock.onmessage?.({ data: JSON.stringify(serverFrame) });
              });
            });
          },
          close: () => {
            sock.readyState = 3;
            (mockServerWs as unknown as { readyState: number }).readyState = WebSocket.CLOSED;
            relay.handleDisconnect(mockServerWs);
            sock.onclose?.({ code: 1000 });
          },
        };
        queueMicrotask(() => sock.onopen?.());
        return sock;
      },
    });

    try {
      const pA = client.connect({ origin: "http://127.0.0.1:18940", token: "tok-a" });
      await vi.waitFor(() => expect(typeof rejectOriginATicket).toBe("function"));

      // Connect to B and verify relay works
      const resB = await client.connect({ origin: "http://127.0.0.1:18941", token: "tok-b" });
      expect(resB.connected).toBe(true);
      const firstInspect = await relay.invoke<{ ok: boolean }>("inspect", { spaceId: "research" });
      expect(firstInspect.ok).toBe(true);

      // Fail stale A ticket (which previously armed a 1s reconnect timer on B!)
      rejectOriginATicket(new Error("origin A ticket failed late"));
      const resA = await pA;
      expect(resA.connected).toBe(false);

      // Wait past the 1,000ms reconnect backoff window (1,250ms)
      await new Promise((r) => setTimeout(r, 1_250));

      // Must STILL have exactly 1 B socket and consecutive relay requests succeed with 0 timeout!
      expect(openedBCount).toBe(1);
      expect(relay.listClients()).toHaveLength(1);
      const secondInspect = await relay.invoke<{ ok: boolean }>("inspect", { spaceId: "research" });
      const thirdInspect = await relay.invoke<{ ok: boolean }>("inspect", { spaceId: "research" });
      expect(secondInspect.ok).toBe(true);
      expect(thirdInspect.ok).toBe(true);
    } finally {
      client.stop();
      relay.dispose();
      await manager.dispose();
    }
  });
});
