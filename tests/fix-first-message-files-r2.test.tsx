// @vitest-environment happy-dom
/**
 * Astra Round 1 Code Review Supplement — Item #6 True-Seam Regression Suite (6.1, 6.2, 6.4, 6.5)
 *
 * Strictly exercises real disk files, real HTTP kernels (`fixture()`), real git worktrees,
 * real `handoffThread`, real `getThreadDetail` reload, real `<FileDrawer />`, real `<ImageLightbox />`,
 * real `<SpotlightApp />`, and real `<App />` with `subscribeSpotlightOpenFile`.
 * All paths are 100% synthetic demo fixtures.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { PROJECT_ASSISTANT_RECIPE_MARKER } from "../src/kernel/memory/projectAssistantFleet";
import { App } from "../src/renderer/App";
import { SpotlightApp } from "../src/renderer/SpotlightApp";
import { ChatTranscript } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { clearDraftAttachments } from "../src/renderer/widgets/ChatCore/ContextBadge";
import { FileDrawer } from "../src/renderer/widgets/FileDrawer";
import { invalidateProjectFileLinks } from "../src/renderer/store/messageFiles";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import * as store from "../src/renderer/store/workbenchStore";
import type { TranscriptItem } from "../src/shared/protocol";
import { fixture } from "./kernelFixture";
import { ensureTestStorage } from "./testStorage";

(window as unknown as import("happy-dom").Window).happyDOM.settings.fetch.disableSameOriginPolicy = true;

const cleanupAll: Array<() => void> = [];
afterAll(() => {
  while (cleanupAll.length) cleanupAll.pop()!();
});

function sha256(buf: Buffer | Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeUniquePng(tag: string): Buffer {
  const payload = Buffer.from(tag, "utf8");
  const out = Buffer.alloc(36 + payload.length);
  Buffer.from("89504e470d0a1a0a", "hex").copy(out, 0);
  out.writeUInt32BE(13, 8);
  out.write("IHDR", 12, "latin1");
  out.writeUInt32BE(4, 16);
  out.writeUInt32BE(4, 20);
  out.writeUInt8(8, 24);
  out.writeUInt8(2, 25);
  payload.copy(out, 29);
  out.write("IEND", out.length - 4, "latin1");
  return out;
}

function initGitRepo(cwd: string) {
  fs.mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Demo User");
  git("config", "user.email", "demo@example.test");
  fs.writeFileSync(path.join(cwd, "README.md"), "# sample-app\n");
  git("add", ".");
  git("commit", "-m", "initial commit");
}

async function makeIsolatedKernelEnv(prefix: string) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(baseDir, "data");
  const kbDir = path.join(baseDir, "obsidian-vault");
  fs.mkdirSync(kbDir, { recursive: true });
  cleanupAll.push(() => fs.rmSync(baseDir, { recursive: true, force: true }));
  const kernel = await fixture({ dataDir, kbDir, authToken: randomUUID() });
  return { baseDir, dataDir, kbDir, kernel };
}

function wireRealKernelBridge(
  nodeMap: Record<string, { client: Awaited<ReturnType<typeof fixture>>["client"]; nodeView: store.NodeView }>,
) {
  const bytesByObjectUrl = new Map<string, Buffer>();
  let urlSeq = 0;

  const clientFor = (nodeId: string) => {
    const entry = nodeMap[nodeId];
    if (!entry) throw new Error(`Unknown node: ${nodeId}`);
    if (entry.nodeView.status !== "online") throw new Error("来源设备离线");
    return entry.client;
  };

  const resolveSpy = vi.spyOn(store, "resolveProjectFiles").mockImplementation(async (nodeId, projectId, req) => {
    return clientFor(nodeId).resolveProjectFiles(projectId, req);
  });

  const previewSpy = vi.spyOn(store, "loadFilePreview").mockImplementation(async (nodeId, projectId, relPath, signal, threadId) => {
    return clientFor(nodeId).getFilePreview(projectId, relPath, signal, threadId);
  });

  const rawBlobSpy = vi.spyOn(store, "loadFileRawBlob").mockImplementation(async (nodeId, projectId, relPath, signal, threadId, mimeType) => {
    const raw = await clientFor(nodeId).getFileRaw(projectId, relPath, signal, threadId);
    const buf = Buffer.from(raw.data);
    return new Blob([buf], { type: raw.contentType || mimeType || "application/octet-stream" });
  });

  const rawUrlSpy = vi.spyOn(store, "loadFileRawBlobUrl").mockImplementation(async (nodeId, projectId, relPath, signal, threadId) => {
    const raw = await clientFor(nodeId).getFileRaw(projectId, relPath, signal, threadId);
    const buf = Buffer.from(raw.data);
    const objectUrl = `blob:https://syn.demo.local/r2-raw-${++urlSeq}`;
    bytesByObjectUrl.set(objectUrl, buf);
    return objectUrl;
  });

  const listSpy = vi.spyOn(store, "loadProjectFiles").mockImplementation(async (nodeId, projectId, dir, signal, threadId) => {
    return clientFor(nodeId).listProjectFiles(projectId, dir, signal, threadId);
  });

  return { bytesByObjectUrl, resolveSpy, previewSpy, rawBlobSpy, rawUrlSpy, listSpy };
}

/** Read bytes directly from the mounted ImageLightbox dialog's displayed `<img>` element (never the pre-click bubble thumbnail). */
function readLightboxDisplayedOriginalBytes(
  dialog: Element,
  bytesByObjectUrl: Map<string, Buffer>,
): Buffer {
  const lightboxImg = dialog.querySelector<HTMLImageElement>("img");
  expect(lightboxImg).toBeTruthy();
  const src = lightboxImg!.getAttribute("src") || lightboxImg!.src;
  expect(src).toMatch(/^blob:/);
  const bytes = bytesByObjectUrl.get(src);
  if (!bytes) throw new Error(`No recorded original bytes for lightbox img src=${src}`);
  return bytes;
}

describe("Astra R1 Code Review Supplement — Item #6 True-Seam Tests (6.1, 6.2, 6.4, 6.5)", () => {
  let host: HTMLElement;
  let root: Root;
  let initialWorkbench: store.WorkbenchState;
  let origDesktop: typeof window.synDesktop;

  beforeEach(() => {
    ensureTestStorage();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    initialWorkbench = store.useWorkbench.getState();
    origDesktop = window.synDesktop;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.body.innerHTML = "";
    store.useWorkbench.setState(initialWorkbench, true);
    clearDraftAttachments();
    clearResourceStore();
    window.synDesktop = origDesktop;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // =========================================================================
  // Astra 6.1: 单层目录、目录下带空格文件名、双空格路径 & 删除后绝不回退根目录诱饵
  // =========================================================================
  it("6.1. Opens single-segment dir, dir+spaced filename, and double-space path byte-for-byte across all 3 conversation types, and never falls back to root decoy after deletion", async () => {
    const { baseDir, kernel } = await makeIsolatedKernelEnv("syn-astra61-");
    const projectRoot = path.join(baseDir, "ai workspace", "sample-app");
    const outputDir = path.join(projectRoot, "output");
    const assetsV2 = path.join(projectRoot, "assets", "v2");
    fs.mkdirSync(outputDir, { recursive: true });
    fs.mkdirSync(assetsV2, { recursive: true });

    // Real subdir originals vs same-named different-content root decoys
    const realPdf = Buffer.from("%PDF-1.4\n% REAL-OUTPUT-REPORT-PDF\n");
    const decoyRootPdf = Buffer.from("%PDF-1.4\n% DECOY-ROOT-REPORT-PDF\n");
    const realSpacedPng = makeUniquePng("REAL-ASSETS-V2-SPACED-PNG");
    const decoyRootSpacedPng = makeUniquePng("DECOY-ROOT-SPACED-PNG");
    const realDoubleSpacePng = makeUniquePng("REAL-OUTPUT-DOUBLE-SPACE-PNG");
    const decoyRootDoubleSpacePng = makeUniquePng("DECOY-ROOT-DOUBLE-SPACE-PNG");
    const decoyTailPng = makeUniquePng("DECOY-ROOT-TAIL-PNG");

    const realPdfPath = path.join(outputDir, "报表.pdf");
    const realSpacedPngPath = path.join(assetsV2, "今天 第一版.png");
    const realDoubleSpacePngPath = path.join(outputDir, "今天  第一版.png");

    fs.writeFileSync(realPdfPath, realPdf);
    fs.writeFileSync(path.join(projectRoot, "报表.pdf"), decoyRootPdf);
    fs.writeFileSync(realSpacedPngPath, realSpacedPng);
    fs.writeFileSync(path.join(projectRoot, "今天 第一版.png"), decoyRootSpacedPng);
    fs.writeFileSync(realDoubleSpacePngPath, realDoubleSpacePng);
    fs.writeFileSync(path.join(projectRoot, "今天  第一版.png"), decoyRootDoubleSpacePng);
    fs.writeFileSync(path.join(projectRoot, "第一版.png"), decoyTailPng);

    const project = await kernel.client.createProject({ name: "sample-app", cwd: projectRoot });
    const normalThread = await kernel.client.createThread({ projectId: project.projectId, title: "普通对话-61", entryId: "mock" });
    const projBot = await kernel.client.createBot({
      name: "项目助手-61",
      mode: "persistent",
      entryId: "mock",
      projectId: project.projectId,
      recipeContent: `# 项目助手\n\n- 角色标识：\`${PROJECT_ASSISTANT_RECIPE_MARKER}\`\n`,
    });
    expect(projBot.isProjectAssistant).toBe(true);
    const projSent = await kernel.client.sendBotMessage(projBot.botId, { text: "plain", requestId: randomUUID() });
    await kernel.done(projSent.thread.threadId);
    const masterBot = await kernel.client.createBot({ name: "总控助理-61", mode: "persistent", entryId: "mock", projectId: project.projectId, recipeContent: "# 总控助理\n" });
    const masterSent = await kernel.client.sendBotMessage(masterBot.botId, { text: "plain", requestId: randomUUID() });
    await kernel.done(masterSent.thread.threadId);

    const snap = await kernel.client.snapshot();
    expect(snap.projects.find((p) => p.projectId === project.projectId)?.assistantBotId).toBe(projBot.botId);
    const nodeView = {
      config: { nodeId: "node-61", label: "Demo", baseUrl: kernel.url, token: "t", isLocal: true },
      status: "online",
      snapshot: snap,
    } as unknown as store.NodeView;
    store.useWorkbench.setState({ nodes: { "node-61": nodeView } });
    const bridge = wireRealKernelBridge({ "node-61": { client: kernel.client, nodeView } });

    const threeViews = [
      { label: "普通对话", threadId: normalThread.threadId },
      { label: "项目助手", threadId: projSent.thread.threadId },
      { label: "总控助理", threadId: masterSent.thread.threadId },
    ];

    const now = new Date().toISOString();
    const buildItems = (prefix: string, threadId: string): TranscriptItem[] => [
      { type: "assistant", itemId: `${prefix}-pdf`, threadId, createdAt: now, status: "completed", text: "目录：output/\n1. 报表.pdf" },
      { type: "assistant", itemId: `${prefix}-spaced`, threadId, createdAt: now, status: "completed", text: "目录：assets/v2/\n1. 今天 第一版.png" },
      { type: "assistant", itemId: `${prefix}-dbl`, threadId, createdAt: now, status: "completed", text: "请核对双空格路径 output/今天  第一版.png 的效果" },
    ];

    for (const v of threeViews) {
      invalidateProjectFileLinks("node-61", project.projectId);
      await act(async () => {
        root.render(
          h(ChatTranscript, {
            items: buildItems(`live-${v.label}`, v.threadId),
            nodeId: "node-61",
            projectId: project.projectId,
            threadId: v.threadId,
            online: true,
          }),
        );
      });

      await vi.waitFor(() => {
        expect(host.querySelector('button[data-inline-image="assets/v2/今天 第一版.png"] img')).toBeTruthy();
        expect(host.querySelector('button[data-inline-image="output/今天  第一版.png"] img')).toBeTruthy();
      }, { timeout: 5000 });

      // 1. Single-segment dir + filename: output/报表.pdf
      const pdfRow = host.querySelector(`[data-item-id="live-${v.label}-pdf"]`)!;
      const pdfBtn = [...pdfRow.querySelectorAll("button")].find((b) => b.textContent?.includes("报表.pdf"));
      expect(pdfBtn).toBeTruthy();
      await act(async () => pdfBtn!.click());
      const previewTarget = store.useWorkbench.getState().pendingFilePreview;
      expect(previewTarget).toMatchObject({ nodeId: "node-61", projectId: project.projectId, relPath: "output/报表.pdf" });
      const openedPdf = await kernel.client.getFileRaw(project.projectId, previewTarget!.relPath, undefined, previewTarget!.threadId ?? undefined);
      expect(sha256(Buffer.from(openedPdf.data))).toBe(sha256(realPdf));
      expect(sha256(Buffer.from(openedPdf.data))).not.toBe(sha256(decoyRootPdf));

      // 2. Dir + spaced filename: assets/v2/今天 第一版.png (verify from mounted ImageLightbox <img>!)
      const spacedBtn = host.querySelector<HTMLButtonElement>('button[data-inline-image="assets/v2/今天 第一版.png"]')!;
      await act(async () => spacedBtn.click());
      const spacedDialog = document.body.querySelector('[role="dialog"][aria-label="图片灯箱"]')!;
      const spacedBytes = readLightboxDisplayedOriginalBytes(spacedDialog, bridge.bytesByObjectUrl);
      expect(sha256(spacedBytes)).toBe(sha256(realSpacedPng));
      expect(sha256(spacedBytes)).not.toBe(sha256(decoyRootSpacedPng));
      await act(async () => spacedDialog.querySelector<HTMLButtonElement>('[data-testid="lightbox-close-btn"]')?.click());

      // 3. Double-space unquoted path: output/今天  第一版.png (verify from mounted ImageLightbox <img>!)
      const dblBtn = host.querySelector<HTMLButtonElement>('button[data-inline-image="output/今天  第一版.png"]')!;
      await act(async () => dblBtn.click());
      const dblDialog = document.body.querySelector('[role="dialog"][aria-label="图片灯箱"]')!;
      const dblBytes = readLightboxDisplayedOriginalBytes(dblDialog, bridge.bytesByObjectUrl);
      expect(sha256(dblBytes)).toBe(sha256(realDoubleSpacePng));
      expect(sha256(dblBytes)).not.toBe(sha256(decoyRootDoubleSpacePng));
      expect(sha256(dblBytes)).not.toBe(sha256(decoyTailPng));
      await act(async () => dblDialog.querySelector<HTMLButtonElement>('[data-testid="lightbox-close-btn"]')?.click());
    }

    // Delete all 3 subdir originals while root decoys stay intact -> MUST report missing and NEVER fall back to root decoys!
    fs.unlinkSync(realPdfPath);
    fs.unlinkSync(realSpacedPngPath);
    fs.unlinkSync(realDoubleSpacePngPath);
    invalidateProjectFileLinks("node-61", project.projectId);

    await act(async () => {
      root.render(
        h(ChatTranscript, {
          items: buildItems("deleted", normalThread.threadId),
          nodeId: "node-61",
          projectId: project.projectId,
          threadId: normalThread.threadId,
          online: true,
        }),
      );
    });

    await vi.waitFor(() => {
      const pdfRow = host.querySelector('[data-item-id="deleted-pdf"]')!;
      const spacedRow = host.querySelector('[data-item-id="deleted-spaced"]')!;
      const dblRow = host.querySelector('[data-item-id="deleted-dbl"]')!;
      expect(pdfRow.textContent).toMatch(/原件已移走|未找到/);
      expect(spacedRow.querySelector('[data-image-rejected="missing"]')).toBeTruthy();
      expect(dblRow.querySelector('[data-image-rejected="missing"]')).toBeTruthy();
    }, { timeout: 5000 });

    // Confirm zero decoy images rendered
    expect(host.querySelector('button[data-inline-image="今天 第一版.png"]')).toBeNull();
    expect(host.querySelector('button[data-inline-image="今天  第一版.png"]')).toBeNull();
    expect(host.querySelector('button[data-inline-image="第一版.png"]')).toBeNull();
  }, 25000);

  // =========================================================================
  // Astra 6.2: 同机跨项目图片原图读取与灯箱（不携带项目 A 的 threadId）
  // =========================================================================
  it("6.2. Cross-project image in Project A fetches from Project B WITHOUT passing Project A threadId and opens exact original bytes in ImageLightbox", async () => {
    const { baseDir, kernel } = await makeIsolatedKernelEnv("syn-astra62-");
    const projACwd = path.join(baseDir, "project-a");
    const projBCwd = path.join(baseDir, "project-b");
    const projBAssets = path.join(projBCwd, "assets");
    fs.mkdirSync(projACwd, { recursive: true });
    fs.mkdirSync(projBAssets, { recursive: true });

    const crossImgBytes = makeUniquePng("PROJECT-B-CROSS-ORIGINAL-PNG");
    const crossImgAbs = path.join(projBAssets, "cross.png");
    fs.writeFileSync(crossImgAbs, crossImgBytes);

    const projA = await kernel.client.createProject({ name: "project-a", cwd: projACwd });
    const projB = await kernel.client.createProject({ name: "project-b", cwd: projBCwd });
    const threadA = await kernel.client.createThread({ projectId: projA.projectId, title: "Proj A Thread", entryId: "mock" });

    const snap = await kernel.client.snapshot();
    const nodeView = {
      config: { nodeId: "node-62", label: "Demo", baseUrl: kernel.url, token: "t", isLocal: true },
      status: "online",
      snapshot: snap,
    } as unknown as store.NodeView;
    store.useWorkbench.setState({ nodes: { "node-62": nodeView } });

    const getFileRawSpy = vi.spyOn(kernel.client, "getFileRaw");
    const bridge = wireRealKernelBridge({ "node-62": { client: kernel.client, nodeView } });

    await act(async () => {
      root.render(
        h(ChatTranscript, {
          items: [
            {
              type: "assistant",
              itemId: "a-cross-62",
              threadId: threadA.threadId,
              createdAt: new Date().toISOString(),
              status: "completed",
              text: `引用同机项目 B 的设计图：\`${crossImgAbs}\``,
            },
          ],
          nodeId: "node-62",
          projectId: projA.projectId,
          threadId: threadA.threadId,
          online: true,
        }),
      );
    });

    await vi.waitFor(() => {
      expect(host.querySelector('button[data-inline-image="assets/cross.png"] img')).toBeTruthy();
    }, { timeout: 5000 });

    // Inline raw fetch MUST target projB.projectId and MUST NOT pass threadA.threadId!
    const projBRawCalls = getFileRawSpy.mock.calls.filter(([pid]) => pid === projB.projectId);
    expect(projBRawCalls.length).toBeGreaterThanOrEqual(1);
    for (const [, relPath, , passedThreadId] of projBRawCalls) {
      expect(relPath).toBe("assets/cross.png");
      expect(passedThreadId).toBeUndefined();
    }

    // Open ImageLightbox and verify displayed Lightbox <img> bytes match Project B original byte-for-byte!
    const btn = host.querySelector<HTMLButtonElement>('button[data-inline-image="assets/cross.png"]')!;
    await act(async () => btn.click());
    const dialog62 = document.body.querySelector('[role="dialog"][aria-label="图片灯箱"]')!;
    expect(dialog62).toBeTruthy();

    const originalBytes = readLightboxDisplayedOriginalBytes(dialog62, bridge.bytesByObjectUrl);
    expect(sha256(originalBytes)).toBe(sha256(crossImgBytes));
    // Re-check that no call leaked threadA.threadId to projB
    for (const [pid, , , passedThreadId] of getFileRawSpy.mock.calls) {
      if (pid === projB.projectId) expect(passedThreadId).toBeUndefined();
    }
    await act(async () => dialog62.querySelector<HTMLButtonElement>('[data-testid="lightbox-close-btn"]')?.click());
  }, 20000);

  // =========================================================================
  // Astra 6.4: 真实未合并工作副本 handoffThread 交接后，灯箱“在文件夹显示”与后端路径完全一致
  // =========================================================================
  it("6.4. After real handoffThread of an unmerged worktree, ImageLightbox reveal passes the handed-off worktree file path matching backend filesRoot (never project.cwd)", async () => {
    const { baseDir, kernel } = await makeIsolatedKernelEnv("syn-astra64-");
    const repoCwd = path.join(baseDir, "handoff-wt-repo");
    initGitRepo(repoCwd);

    const project = await kernel.client.createProject({ name: "handoff-wt-repo", cwd: repoCwd });
    const parentThread = await kernel.client.createThread({
      projectId: project.projectId,
      title: "Worktree Parent",
      entryId: "mock",
      useWorktree: true,
    });
    // Send a real turn so parent thread has transcript history before handoff
    await kernel.client.sendMessage(parentThread.threadId, { text: "plain", requestId: randomUUID() });
    await kernel.done(parentThread.threadId);

    const parentDetailBefore = await kernel.client.getThreadDetail(parentThread.threadId);
    expect(parentDetailBefore.thread.worktree?.status).toBe("active");
    const wtRoot = fs.realpathSync(parentDetailBefore.thread.worktree!.path);

    // Put real PNG inside the unmerged worktree AND a decoy in main repoCwd
    const wtImgBytes = makeUniquePng("UNMERGED-WORKTREE-ONLY-ORIGINAL");
    const mainDecoyBytes = makeUniquePng("MAIN-CWD-DECOY-DO-NOT-OPEN");
    const wtAssetsDir = path.join(wtRoot, "assets");
    const mainAssetsDir = path.join(repoCwd, "assets");
    fs.mkdirSync(wtAssetsDir, { recursive: true });
    fs.mkdirSync(mainAssetsDir, { recursive: true });
    const expectedWtAbs = path.join(wtAssetsDir, "wt-handoff-shot.png");
    fs.writeFileSync(expectedWtAbs, wtImgBytes);
    fs.writeFileSync(path.join(mainAssetsDir, "wt-handoff-shot.png"), mainDecoyBytes);

    // Execute REAL handoffThread (transfers worktree ownership to child thread; NOT merged back to main!)
    const childThread = await kernel.client.handoffThread(parentThread.threadId, { agentId: "mock" });
    const parentDetailAfter = await kernel.client.getThreadDetail(parentThread.threadId);
    expect(parentDetailAfter.thread.worktree).toMatchObject({
      status: "handed_off",
      handedOffTo: childThread.threadId,
    });

    // Backend preview & raw read on parentThread MUST resolve inside the handed-off worktree
    const backendPreview = await kernel.client.getFilePreview(project.projectId, "assets/wt-handoff-shot.png", undefined, parentThread.threadId);
    expect(backendPreview.absPath).toBe(expectedWtAbs);
    const backendRaw = await kernel.client.getFileRaw(project.projectId, "assets/wt-handoff-shot.png", undefined, parentThread.threadId);
    expect(sha256(Buffer.from(backendRaw.data))).toBe(sha256(wtImgBytes));

    // Render from parentThread, open ImageLightbox, click reveal -> MUST call showItemInFolder with expectedWtAbs (NOT repoCwd)!
    const showItemInFolder = vi.fn().mockResolvedValue(undefined);
    const openDirectoryPath = vi.fn().mockResolvedValue(undefined);
    window.synDesktop = {
      platform: "darwin",
      showItemInFolder,
      openDirectoryPath,
    } as unknown as typeof window.synDesktop;

    const snap = await kernel.client.snapshot();
    const nodeView = {
      config: { nodeId: "node-64", label: "Demo Mac", baseUrl: kernel.url, token: "t", isLocal: true },
      status: "online",
      snapshot: snap,
    } as unknown as store.NodeView;
    store.useWorkbench.setState({ nodes: { "node-64": nodeView } });
    const bridge = wireRealKernelBridge({ "node-64": { client: kernel.client, nodeView } });

    await act(async () => {
      root.render(
        h(ChatTranscript, {
          items: [
            {
              type: "assistant",
              itemId: "a-wt-handoff-64",
              threadId: parentThread.threadId,
              createdAt: new Date().toISOString(),
              status: "completed",
              text: "查看未合并工作副本图片：`assets/wt-handoff-shot.png`",
            },
          ],
          nodeId: "node-64",
          projectId: project.projectId,
          threadId: parentThread.threadId,
          online: true,
        }),
      );
    });

    await vi.waitFor(() => {
      expect(host.querySelector('button[data-inline-image="assets/wt-handoff-shot.png"] img')).toBeTruthy();
    }, { timeout: 5000 });

    const btn = host.querySelector<HTMLButtonElement>('button[data-inline-image="assets/wt-handoff-shot.png"]')!;
    await act(async () => btn.click());
    const dialog = document.body.querySelector('[role="dialog"][aria-label="图片灯箱"]')!;
    expect(dialog).toBeTruthy();
    expect(sha256(readLightboxDisplayedOriginalBytes(dialog, bridge.bytesByObjectUrl))).toBe(sha256(wtImgBytes));

    let revealBtn: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      revealBtn = [...dialog!.querySelectorAll("button")].find(
        (b) => (/在访达显示|在文件夹显示/.test((b.title || "") + " " + (b.textContent || ""))) && !b.disabled,
      );
      expect(revealBtn).toBeTruthy();
    });
    await act(async () => revealBtn!.click());

    expect(showItemInFolder).toHaveBeenCalledWith(expectedWtAbs);
    expect(showItemInFolder).not.toHaveBeenCalledWith(path.join(fs.realpathSync(repoCwd), "assets/wt-handoff-shot.png"));
    expect(openDirectoryPath).not.toHaveBeenCalled();
    await act(async () => dialog!.querySelector<HTMLButtonElement>('[data-testid="lightbox-close-btn"]')?.click());
  }, 25000);

  // =========================================================================
  // Astra 6.5a: 三种对话真实 API 发送 -> 磁盘落盘 -> getThreadDetail 重载 -> 渲染点击 -> 原件字节核对
  // =========================================================================
  it("6.5a. All 3 conversation types complete real API send -> disk persist -> getThreadDetail reload -> render & open original bytes byte-for-byte", async () => {
    const { baseDir, kernel } = await makeIsolatedKernelEnv("syn-astra65a-");
    const projectRoot = path.join(baseDir, "sample-app-65a");
    fs.mkdirSync(projectRoot, { recursive: true });

    const project = await kernel.client.createProject({ name: "sample-app-65a", cwd: projectRoot });
    const normalThread = await kernel.client.createThread({ projectId: project.projectId, title: "普通对话-65a", entryId: "mock" });
    const projBot = await kernel.client.createBot({
      name: "项目助手-65a",
      mode: "persistent",
      entryId: "mock",
      projectId: project.projectId,
      recipeContent: `# 项目助手\n\n- 角色标识：\`${PROJECT_ASSISTANT_RECIPE_MARKER}\`\n`,
    });
    expect(projBot.isProjectAssistant).toBe(true);
    const masterBot = await kernel.client.createBot({ name: "总控助理-65a", mode: "persistent", entryId: "mock", projectId: project.projectId, recipeContent: "# 总控助理\n" });

    // 1. Normal thread: real upload -> real sendMessage -> wait done -> reload via getThreadDetail
    const normalPng = makeUniquePng("REAL-API-NORMAL-THREAD-PNG");
    const normalUp = await kernel.client.uploadAttachment(project.projectId, {
      fileName: "normal-65a.png",
      mimeType: "image/png",
      contentBase64: normalPng.toString("base64"),
      threadId: normalThread.threadId,
    });
    await kernel.client.sendMessage(normalThread.threadId, {
      text: "plain",
      attachments: [{ relPath: normalUp.relPath, name: "normal-65a.png", mimeType: "image/png", sizeBytes: normalUp.sizeBytes }],
      requestId: randomUUID(),
    });
    await kernel.done(normalThread.threadId);

    // 2. Project assistant: real upload -> real sendBotMessage -> wait done -> reload via getThreadDetail
    const projPng = makeUniquePng("REAL-API-PROJECT-BOT-PNG");
    const projUp = await kernel.client.uploadAttachment(project.projectId, {
      fileName: "proj-bot-65a.png",
      mimeType: "image/png",
      contentBase64: projPng.toString("base64"),
    });
    const projSent = await kernel.client.sendBotMessage(projBot.botId, {
      text: "plain",
      attachments: [{ relPath: projUp.relPath, name: "proj-bot-65a.png", mimeType: "image/png", sizeBytes: projUp.sizeBytes }],
      requestId: randomUUID(),
    });
    await kernel.done(projSent.thread.threadId);

    // 3. Control assistant: real upload -> real sendBotMessage -> wait done -> reload via getThreadDetail
    const masterPng = makeUniquePng("REAL-API-MASTER-BOT-PNG");
    const masterUp = await kernel.client.uploadAttachment(project.projectId, {
      fileName: "master-bot-65a.png",
      mimeType: "image/png",
      contentBase64: masterPng.toString("base64"),
    });
    const masterSent = await kernel.client.sendBotMessage(masterBot.botId, {
      text: "plain",
      attachments: [{ relPath: masterUp.relPath, name: "master-bot-65a.png", mimeType: "image/png", sizeBytes: masterUp.sizeBytes }],
      requestId: randomUUID(),
    });
    await kernel.done(masterSent.thread.threadId);

    const snap = await kernel.client.snapshot();
    expect(snap.projects.find((p) => p.projectId === project.projectId)?.assistantBotId).toBe(projBot.botId);
    const nodeView = {
      config: { nodeId: "node-65a", label: "Demo", baseUrl: kernel.url, token: "t", isLocal: true },
      status: "online",
      snapshot: snap,
    } as unknown as store.NodeView;
    store.useWorkbench.setState({ nodes: { "node-65a": nodeView } });
    const bridge = wireRealKernelBridge({ "node-65a": { client: kernel.client, nodeView } });

    const cases = [
      { label: "普通对话", threadId: normalThread.threadId, relPath: normalUp.relPath, expectedBytes: normalPng },
      { label: "项目助手", threadId: projSent.thread.threadId, relPath: projUp.relPath, expectedBytes: projPng },
      { label: "总控助理", threadId: masterSent.thread.threadId, relPath: masterUp.relPath, expectedBytes: masterPng },
    ];

    for (const c of cases) {
      // Reload persisted items straight from disk via real HTTP getThreadDetail!
      const reloaded = await kernel.client.getThreadDetail(c.threadId);
      expect(reloaded.items.some((i) => i.type === "user" && i.attachments?.some((a) => a.relPath === c.relPath))).toBe(true);

      await act(async () => {
        root.render(
          h(ChatTranscript, {
            items: reloaded.items,
            nodeId: "node-65a",
            projectId: project.projectId,
            threadId: c.threadId,
            online: true,
          }),
        );
      });

      await vi.waitFor(() => {
        expect(host.querySelector(`button[data-inline-image="${c.relPath}"] img`)).toBeTruthy();
      }, { timeout: 5000 });

      const btn = host.querySelector<HTMLButtonElement>(`button[data-inline-image="${c.relPath}"]`)!;
      await act(async () => btn.click());
      const lbDialog = document.body.querySelector('[role="dialog"][aria-label="图片灯箱"]')!;
      expect(lbDialog).toBeTruthy();
      expect(sha256(readLightboxDisplayedOriginalBytes(lbDialog, bridge.bytesByObjectUrl))).toBe(sha256(c.expectedBytes));
      await act(async () => lbDialog.querySelector<HTMLButtonElement>('[data-testid="lightbox-close-btn"]')?.click());
    }
  }, 30000);

  // =========================================================================
  // Astra 6.5b: 本人气泡点击本地路径 -> 挂载真实 FileDrawer 渲染出磁盘原件正文
  // =========================================================================
  it("6.5b. Clicking a pasted local file path in user bubble loads and displays the real disk file body inside mounted FileDrawer", async () => {
    const { baseDir, kernel } = await makeIsolatedKernelEnv("syn-astra65b-");
    const projectRoot = path.join(baseDir, "sample-app-65b");
    const docsDir = path.join(projectRoot, "docs");
    fs.mkdirSync(docsDir, { recursive: true });
    const uniqueToken = "USER-BUBBLE-FILE-DRAWER-BODY-65B-VERIFIED";
    fs.writeFileSync(path.join(docsDir, "用户气泡正文.md"), `# 用户气泡直达\n\n${uniqueToken}\n`);

    const project = await kernel.client.createProject({ name: "sample-app-65b", cwd: projectRoot });
    const thread = await kernel.client.createThread({ projectId: project.projectId, title: "Bubble To Drawer", entryId: "mock" });

    // Real API send -> real disk reload via getThreadDetail
    await kernel.client.sendMessage(thread.threadId, {
      text: "请帮我检查 docs/用户气泡正文.md 的内容",
      requestId: randomUUID(),
    });
    await kernel.done(thread.threadId);
    const reloaded = await kernel.client.getThreadDetail(thread.threadId);

    const snap = await kernel.client.snapshot();
    const nodeView = {
      config: { nodeId: "node-65b", label: "Demo", baseUrl: kernel.url, token: "t", isLocal: true },
      status: "online",
      snapshot: snap,
    } as unknown as store.NodeView;
    store.useWorkbench.setState({ nodes: { "node-65b": nodeView } });
    wireRealKernelBridge({ "node-65b": { client: kernel.client, nodeView } });

    await act(async () => {
      root.render(
        h("div", {}, [
          h(ChatTranscript, {
            key: "transcript",
            items: reloaded.items,
            nodeId: "node-65b",
            projectId: project.projectId,
            threadId: thread.threadId,
            online: true,
          }),
          h(FileDrawer, {
            key: "drawer",
            node: nodeView,
            thread: snap.threads.find((t) => t.threadId === thread.threadId),
            previewProjectId: project.projectId,
          }),
        ]),
      );
    });

    let userFileBtn: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      const userRow = host.querySelector('[data-chat-role="user"]');
      userFileBtn = [...(userRow?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.includes("docs/用户气泡正文.md"));
      expect(userFileBtn).toBeTruthy();
    }, { timeout: 5000 });

    await act(async () => userFileBtn!.click());

    // Assert real FileDrawer actually fetched and rendered the exact disk file body!
    await vi.waitFor(() => {
      const drawer = host.querySelector('[data-testid="file-drawer-root"]');
      expect(drawer?.textContent).toContain(uniqueToken);
    }, { timeout: 5000 });
  }, 20000);

  // =========================================================================
  // Astra 6.5c: SpotlightApp 点击非图片文件 -> subscribeSpotlightOpenFile -> 真实 App/FileDrawer 打开原件且不劫持主窗
  // =========================================================================
  it("6.5c. SpotlightApp non-image click drives App subscribeSpotlightOpenFile -> opens real FileDrawer with disk body while preserving main selected thread and draft", async () => {
    const { baseDir, kernel } = await makeIsolatedKernelEnv("syn-astra65c-");
    const mainProjRoot = path.join(baseDir, "main-workspace");
    const botProjRoot = path.join(baseDir, "bot-workspace");
    fs.mkdirSync(mainProjRoot, { recursive: true });
    fs.mkdirSync(path.join(botProjRoot, "docs"), { recursive: true });
    const uniqueBody = "SPOTLIGHT-TO-MAIN-FILE-DRAWER-BODY-65C-OK";
    fs.writeFileSync(path.join(botProjRoot, "docs", "桌宠实测正文.md"), `# 桌宠实测正文\n\n${uniqueBody}\n`);

    const mainProj = await kernel.client.createProject({ name: "main-workspace", cwd: mainProjRoot });
    const botProj = await kernel.client.createProject({ name: "bot-workspace", cwd: botProjRoot });
    const mainThread = await kernel.client.createThread({ projectId: mainProj.projectId, title: "主窗口活跃对话", entryId: "mock" });
    const spotBot = await kernel.client.createBot({
      name: "总控助理",
      mode: "persistent",
      entryId: "mock",
      projectId: botProj.projectId,
      recipeContent: "# 总控助理\n",
    });
    const spotSent = await kernel.client.sendBotMessage(spotBot.botId, {
      text: "docs/桌宠实测正文.md",
      requestId: randomUUID(),
    });
    await kernel.done(spotSent.thread.threadId);
    const reloadedSpot = await kernel.client.getThreadDetail(spotSent.thread.threadId);
    const snap = await kernel.client.snapshot();

    // Wire real Spotlight -> Main window IPC loop (`spotlightOpenFile` -> `onSpotlightOpenFile` listeners registered by App)
    type SpotlightOpenPayload = {
      nodeId: string;
      projectId: string;
      relPath: string;
      threadId?: string | null;
      line?: number;
      kbRelPath?: string;
    };
    const openFileListeners = new Set<(target: SpotlightOpenPayload) => void>();
    const spotlightOpenFile = vi.fn(async (target: SpotlightOpenPayload) => {
      for (const listener of openFileListeners) listener(target);
    });
    const onSpotlightOpenFile = vi.fn((cb: (target: SpotlightOpenPayload) => void) => {
      openFileListeners.add(cb);
      return () => openFileListeners.delete(cb);
    });

    window.synDesktop = {
      platform: "darwin",
      mascotGetState: vi.fn().mockResolvedValue({ state: { boundBotKey: `node-65c:${spotBot.botId}` } }),
      onMascotState: vi.fn().mockReturnValue(() => {}),
      onSpotlightSeedQuote: vi.fn().mockReturnValue(() => {}),
      hideSpotlight: vi.fn().mockResolvedValue(undefined),
      readSpotlightClipboard: vi.fn().mockResolvedValue({ text: "" }),
      transferSpotlight: vi.fn().mockResolvedValue(undefined),
      spotlightOpenFile,
      onSpotlightOpenFile,
    } as unknown as typeof window.synDesktop;

    const nodeView = {
      config: { nodeId: "node-65c", label: "Demo Mac", baseUrl: kernel.url, token: "t", isLocal: true },
      status: "online",
      snapshot: snap,
    } as unknown as store.NodeView;

    const mainDraftKey = `node-65c:${mainThread.threadId}`;
    const mainDraftText = "主窗口正在写的草稿-65C-不可丢失";
    store.useWorkbench.setState({
      nodes: { "node-65c": nodeView },
      selected: { nodeId: "node-65c", threadId: mainThread.threadId },
      draftsByThread: { [mainDraftKey]: mainDraftText },
      botItemsByThread: {
        [`node-65c:${spotSent.thread.threadId}`]: reloadedSpot.items,
      },
    });

    wireRealKernelBridge({ "node-65c": { client: kernel.client, nodeView } });
    vi.spyOn(store, "bootstrap").mockResolvedValue(undefined as never);
    vi.spyOn(store, "loadBotThreadDetail").mockResolvedValue(undefined as never);
    vi.spyOn(store, "loadMemoryState").mockResolvedValue({
      pendingCount: 0,
      changes: [],
      whoami: { content: "", fullContent: "", updatedAt: new Date().toISOString() },
    } as never);
    const selectThreadSpy = vi.spyOn(store, "selectThread").mockResolvedValue(undefined as never);

    // Mount real App (registers subscribeSpotlightOpenFile & FileDrawer) alongside real SpotlightApp!
    await act(async () => {
      root.render(
        h("div", {}, [
          h("div", { key: "main-win", "data-testid": "main-win-host" }, h(App)),
          h("div", { key: "spot-win", "data-testid": "spot-win-host" }, h(SpotlightApp)),
        ]),
      );
    });

    expect(onSpotlightOpenFile).toHaveBeenCalled();

    let spotFileBtn: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      const spotHost = host.querySelector('[data-testid="spot-win-host"]');
      spotFileBtn = [...(spotHost?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.includes("docs/桌宠实测正文.md"));
      expect(spotFileBtn).toBeTruthy();
    }, { timeout: 5000 });

    await act(async () => spotFileBtn!.click());

    // 1. SpotlightApp invoked spotlightOpenFile IPC
    expect(spotlightOpenFile).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: "node-65c",
        projectId: botProj.projectId,
        relPath: "docs/桌宠实测正文.md",
      }),
    );

    // 2. Main window FileDrawer opened and displayed the real disk file body!
    await vi.waitFor(() => {
      const mainHost = host.querySelector('[data-testid="main-win-host"]');
      const drawer = mainHost?.querySelector('[data-testid="file-drawer-root"]');
      expect(drawer?.textContent).toContain(uniqueBody);
    }, { timeout: 5000 });

    // 3. Main window active thread focus & unsent draft remain 100% unchanged!
    expect(selectThreadSpy).not.toHaveBeenCalledWith("node-65c", spotSent.thread.threadId);
    expect(store.useWorkbench.getState().selected).toEqual({ nodeId: "node-65c", threadId: mainThread.threadId });
    expect(store.useWorkbench.getState().draftsByThread[mainDraftKey]).toBe(mainDraftText);
  }, 25000);

  // =========================================================================
  // Astra R2 #11: 5 组空格路径防残片 + 同一 Markdown 段落内多目录不串单（真磁盘 + Lightbox <img> 字节核对）
  // =========================================================================
  it("R2 #11. Opens 5 spaced-path shapes without root decoy fallback and isolates multiple directories inside a single Markdown paragraph", async () => {
    const { baseDir, kernel } = await makeIsolatedKernelEnv("syn-astra-r2-11-");
    const projectRoot = path.join(baseDir, "sample-app-11");
    for (const sub of ["output", "My Images", "a", "b"]) fs.mkdirSync(path.join(projectRoot, sub), { recursive: true });

    const realConnectorCn = makeUniquePng("R2-11-OUTPUT-CN-CONNECTOR");
    const realConnectorEn = makeUniquePng("R2-11-OUTPUT-EN-CONNECTOR");
    const realTrailingDot = makeUniquePng("R2-11-OUTPUT-TRAILING-DOT");
    const realSpacedDir = makeUniquePng("R2-11-MY-IMAGES-DIR");
    const realDirA = makeUniquePng("R2-11-DIR-A-SAME-NAME");
    const realDirB = makeUniquePng("R2-11-DIR-B-SAME-NAME");
    const decoyFirst = makeUniquePng("R2-11-DECOY-ROOT-FIRST");
    const decoyPepper = makeUniquePng("R2-11-DECOY-ROOT-PEPPER");
    const decoyFile = makeUniquePng("R2-11-DECOY-ROOT-FILE");
    const decoySameName = makeUniquePng("R2-11-DECOY-ROOT-SAME-NAME");

    const fCn = path.join(projectRoot, "output", "今天 的 第一版.png");
    const fEn = path.join(projectRoot, "output", "Salt and Pepper.png");
    const fDot = path.join(projectRoot, "output", "今天 第一版.png");
    const fMyImg = path.join(projectRoot, "My Images", "文件.png");
    fs.writeFileSync(fCn, realConnectorCn);
    fs.writeFileSync(fEn, realConnectorEn);
    fs.writeFileSync(fDot, realTrailingDot);
    fs.writeFileSync(fMyImg, realSpacedDir);
    fs.writeFileSync(path.join(projectRoot, "a", "同名.png"), realDirA);
    fs.writeFileSync(path.join(projectRoot, "b", "同名.png"), realDirB);
    fs.writeFileSync(path.join(projectRoot, "第一版.png"), decoyFirst);
    fs.writeFileSync(path.join(projectRoot, "Pepper.png"), decoyPepper);
    fs.writeFileSync(path.join(projectRoot, "文件.png"), decoyFile);
    fs.writeFileSync(path.join(projectRoot, "同名.png"), decoySameName);

    const project = await kernel.client.createProject({ name: "sample-app-11", cwd: projectRoot });
    const thread = await kernel.client.createThread({ projectId: project.projectId, title: "R2 #11", entryId: "mock" });
    const snap = await kernel.client.snapshot();
    const nodeView = {
      config: { nodeId: "node-r2-11", label: "Demo", baseUrl: kernel.url, token: "t", isLocal: true },
      status: "online",
      snapshot: snap,
    } as unknown as store.NodeView;
    store.useWorkbench.setState({ nodes: { "node-r2-11": nodeView } });
    const bridge = wireRealKernelBridge({ "node-r2-11": { client: kernel.client, nodeView } });

    const now = new Date().toISOString();
    const spacedMsg = [
      "连接词中文：output/今天 的 第一版.png",
      "连接词英文：output/Salt and Pepper.png",
      "句末点号：output/今天 第一版.png.",
      "目录带空格：My Images/文件.png",
      "四空格拒收：output/今天    第一版.png",
    ].join("\n");
    const multiDirImgMsg = ["目录：a/", "![图1](同名.png)", "目录：b/", "![图2](同名.png)"].join("\n");
    const multiDirCodeMsg = ["目录：a/", "`同名.png`", "目录：b/", "`同名.png`"].join("\n");

    await act(async () => {
      root.render(
        h(ChatTranscript, {
          items: [
            { type: "assistant", itemId: "r2-11-spaced", threadId: thread.threadId, createdAt: now, status: "completed", text: spacedMsg },
            { type: "assistant", itemId: "r2-11-multi-img", threadId: thread.threadId, createdAt: now, status: "completed", text: multiDirImgMsg },
            { type: "assistant", itemId: "r2-11-multi-code", threadId: thread.threadId, createdAt: now, status: "completed", text: multiDirCodeMsg },
          ],
          nodeId: "node-r2-11",
          projectId: project.projectId,
          threadId: thread.threadId,
          online: true,
        }),
      );
    });

    const expectLightboxSha = async (selector: string, expected: Buffer, decoys: Buffer[]) => {
      let btn: HTMLButtonElement | null = null;
      await vi.waitFor(() => {
        btn = host.querySelector<HTMLButtonElement>(selector);
        expect(btn?.querySelector("img")).toBeTruthy();
      }, { timeout: 5000 });
      await act(async () => btn!.click());
      const dialog = document.body.querySelector('[role="dialog"][aria-label="图片灯箱"]')!;
      expect(dialog).toBeTruthy();
      const gotSha = sha256(readLightboxDisplayedOriginalBytes(dialog, bridge.bytesByObjectUrl));
      expect(gotSha).toBe(sha256(expected));
      for (const d of decoys) expect(gotSha).not.toBe(sha256(d));
      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="lightbox-close-btn"]')?.click());
    };

    // 1. All 4 valid spaced paths open exact subdir bytes; 4+ space path NEVER opens root decoy
    await expectLightboxSha('button[data-inline-image="output/今天 的 第一版.png"]', realConnectorCn, [decoyFirst]);
    await expectLightboxSha('button[data-inline-image="output/Salt and Pepper.png"]', realConnectorEn, [decoyPepper]);
    await expectLightboxSha('button[data-inline-image="output/今天 第一版.png"]', realTrailingDot, [decoyFirst]);
    await expectLightboxSha('button[data-inline-image="My Images/文件.png"]', realSpacedDir, [decoyFile]);
    expect(host.querySelector('button[data-inline-image="第一版.png"]')).toBeNull();

    // 2. Single-paragraph multi-directory (image variant & inlineCode variant): 1st -> a/同名.png, 2nd -> b/同名.png
    await expectLightboxSha('[data-item-id="r2-11-multi-img"] button[data-inline-image="a/同名.png"]', realDirA, [realDirB, decoySameName]);
    await expectLightboxSha('[data-item-id="r2-11-multi-img"] button[data-inline-image="b/同名.png"]', realDirB, [realDirA, decoySameName]);
    await expectLightboxSha('[data-item-id="r2-11-multi-code"] button[data-inline-image="a/同名.png"]', realDirA, [realDirB, decoySameName]);
    await expectLightboxSha('[data-item-id="r2-11-multi-code"] button[data-inline-image="b/同名.png"]', realDirB, [realDirA, decoySameName]);

    // 3. Delete all 4 subdir spaced originals -> MUST show missing and NEVER fall back to root decoys
    for (const p of [fCn, fEn, fDot, fMyImg]) fs.unlinkSync(p);
    invalidateProjectFileLinks("node-r2-11", project.projectId);
    await act(async () => {
      root.render(
        h(ChatTranscript, {
          items: [{ type: "assistant", itemId: "r2-11-spaced-deleted", threadId: thread.threadId, createdAt: now, status: "completed", text: spacedMsg }],
          nodeId: "node-r2-11",
          projectId: project.projectId,
          threadId: thread.threadId,
          online: true,
        }),
      );
    });
    await vi.waitFor(() => {
      expect(host.querySelectorAll('[data-image-rejected="missing"]').length).toBeGreaterThanOrEqual(4);
    }, { timeout: 5000 });
    expect(host.querySelector('button[data-inline-image="第一版.png"]')).toBeNull();
    expect(host.querySelector('button[data-inline-image="Pepper.png"]')).toBeNull();
    expect(host.querySelector('button[data-inline-image="文件.png"]')).toBeNull();
  }, 25000);

  // =========================================================================
  // Astra R2 #13: 交接后未合并工作副本在 loadFilePreview 失败时灯箱严禁回退主项目同名文件
  // =========================================================================
  it("R2 #13. Handed-off unmerged worktree image never falls back to project.cwd decoy in ImageLightbox when loadFilePreview fails", async () => {
    const { baseDir, kernel } = await makeIsolatedKernelEnv("syn-astra-r2-13-");
    const repoCwd = path.join(baseDir, "handoff-fail-repo");
    initGitRepo(repoCwd);

    const project = await kernel.client.createProject({ name: "handoff-fail-repo", cwd: repoCwd });
    const parentThread = await kernel.client.createThread({
      projectId: project.projectId,
      title: "Handoff Reveal Fail",
      entryId: "mock",
      useWorktree: true,
    });

    // Upload real user attachment inside the active worktree (user attachment has no pre-verified absPath, so Lightbox must verify via loadFilePreview!)
    const wtOnlyBytes = makeUniquePng("R2-13-WORKTREE-ONLY-ATTACHMENT");
    const mainDecoyBytes = makeUniquePng("R2-13-MAIN-CWD-DECOY");
    const uploaded = await kernel.client.uploadAttachment(project.projectId, {
      fileName: "handoff-guard.png",
      mimeType: "image/png",
      contentBase64: wtOnlyBytes.toString("base64"),
      threadId: parentThread.threadId,
    });
    // Place same-named decoy at exact same relPath in main repoCwd
    const mainDecoyFile = path.join(repoCwd, uploaded.relPath);
    fs.mkdirSync(path.dirname(mainDecoyFile), { recursive: true });
    fs.writeFileSync(mainDecoyFile, mainDecoyBytes);

    await kernel.client.sendMessage(parentThread.threadId, {
      text: "plain",
      attachments: [{ relPath: uploaded.relPath, name: "handoff-guard.png", mimeType: "image/png", sizeBytes: uploaded.sizeBytes }],
      requestId: randomUUID(),
    });
    await kernel.done(parentThread.threadId);

    // Real handoffThread -> parent worktree is now handed_off (unmerged!)
    const childThread = await kernel.client.handoffThread(parentThread.threadId, { agentId: "mock" });
    const reloadedParent = await kernel.client.getThreadDetail(parentThread.threadId);
    expect(reloadedParent.thread.worktree).toMatchObject({ status: "handed_off", handedOffTo: childThread.threadId });

    const showItemInFolder = vi.fn().mockResolvedValue(undefined);
    const openDirectoryPath = vi.fn().mockResolvedValue(undefined);
    const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "" as never);
    window.synDesktop = {
      platform: "darwin",
      showItemInFolder,
      openDirectoryPath,
    } as unknown as typeof window.synDesktop;

    const snap = await kernel.client.snapshot();
    const nodeView = {
      config: { nodeId: "node-r2-13", label: "Demo Mac", baseUrl: kernel.url, token: "t", isLocal: true },
      status: "online",
      snapshot: snap,
    } as unknown as store.NodeView;
    store.useWorkbench.setState({ nodes: { "node-r2-13": nodeView } });
    const bridge = wireRealKernelBridge({ "node-r2-13": { client: kernel.client, nodeView } });

    await act(async () => {
      root.render(
        h(ChatTranscript, {
          items: reloadedParent.items,
          nodeId: "node-r2-13",
          projectId: project.projectId,
          threadId: parentThread.threadId,
          online: true,
        }),
      );
    });

    await vi.waitFor(() => {
      expect(host.querySelector(`button[data-inline-image="${uploaded.relPath}"] img`)).toBeTruthy();
    }, { timeout: 5000 });

    // Force path verification (loadFilePreview) to fail BEFORE opening ImageLightbox
    bridge.previewSpy.mockRejectedValue(new Error("preview verification unavailable"));

    const btn = host.querySelector<HTMLButtonElement>(`button[data-inline-image="${uploaded.relPath}"]`)!;
    await act(async () => btn.click());
    const dialog = document.body.querySelector('[role="dialog"][aria-label="图片灯箱"]')!;
    expect(dialog).toBeTruthy();
    // Image displayed in Lightbox is still the real worktree bytes (not main decoy)
    expect(sha256(readLightboxDisplayedOriginalBytes(dialog, bridge.bytesByObjectUrl))).toBe(sha256(wtOnlyBytes));

    const revealBtn = [...dialog.querySelectorAll("button")].find(
      (b) => /在访达显示|在文件夹显示/.test((b.title || "") + " " + (b.textContent || "")),
    );
    expect(revealBtn).toBeTruthy();
    await act(async () => revealBtn!.click());

    // MUST NEVER reveal project.cwd decoy; showItemInFolder & openDirectoryPath MUST stay 0, and toast error explains inability to verify dir!
    expect(showItemInFolder).toHaveBeenCalledTimes(0);
    expect(openDirectoryPath).toHaveBeenCalledTimes(0);
    expect(toastErrorSpy).toHaveBeenCalledWith(expect.stringMatching(/无法核实.*目录/));
    await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="lightbox-close-btn"]')?.click());
  }, 25000);

  // =========================================================================
  // DEF-1: 已访问过文件栏(visitedModes.has("files"))后，BotShortcut <-> 主对话 连续首击预览竞态回归
  // =========================================================================
  it("DEF-1. Preserves 1st-click FileDrawer body on both BotShortcut preview and reverse return to main thread after files panel was previously visited", async () => {
    const { baseDir, kernel } = await makeIsolatedKernelEnv("syn-def1-race-");
    const projectRoot = path.join(baseDir, "sample-app-def1");
    fs.mkdirSync(path.join(projectRoot, "docs"), { recursive: true });
    const botFileToken = "DEF1-BOT-FILE-BODY-FIRST-CLICK-OK";
    const mainFileToken = "DEF1-MAIN-FILE-BODY-FIRST-CLICK-OK";
    fs.writeFileSync(path.join(projectRoot, "docs", "总控初稿.md"), `# 总控初稿\n\n${botFileToken}\n`);
    fs.writeFileSync(path.join(projectRoot, "docs", "主窗正文.md"), `# 主窗正文\n\n${mainFileToken}\n`);

    const project = await kernel.client.createProject({ name: "sample-app-def1", cwd: projectRoot });
    const mainThread = await kernel.client.createThread({ projectId: project.projectId, title: "主窗普通对话-DEF1", entryId: "mock" });
    const masterBot = await kernel.client.createBot({
      name: "总控助理",
      mode: "persistent",
      entryId: "mock",
      projectId: project.projectId,
      recipeContent: "# 总控助理\n",
    });
    const botSent = await kernel.client.sendBotMessage(masterBot.botId, { text: "plain", requestId: randomUUID() });
    await kernel.done(botSent.thread.threadId);
    const snap = await kernel.client.snapshot();

    const nodeId = "node-def1";
    const nodeView = {
      config: { nodeId, label: "Demo Mac", baseUrl: kernel.url, token: "t", isLocal: true },
      status: "online",
      snapshot: snap,
    } as unknown as store.NodeView;
    const now = new Date().toISOString();
    const mainDraftKey = `${nodeId}:${mainThread.threadId}`;
    const mainDraftText = "DEF1-主窗口未发送草稿-必须完整保留";

    store.useWorkbench.setState({
      nodes: { [nodeId]: nodeView },
      selected: { nodeId, threadId: mainThread.threadId },
      draftsByThread: { [mainDraftKey]: mainDraftText },
      items: [
        {
          type: "assistant",
          itemId: "def1-main-msg",
          threadId: mainThread.threadId,
          createdAt: now,
          status: "completed",
          text: "请核对主对话文档 `docs/主窗正文.md`",
        },
      ],
      botItemsByThread: {
        [`${nodeId}:${botSent.thread.threadId}`]: [
          {
            type: "assistant",
            itemId: "def1-bot-msg",
            threadId: botSent.thread.threadId,
            createdAt: now,
            status: "completed",
            text: "请先看总控文档 `docs/总控初稿.md`",
          },
        ],
      },
    });

    wireRealKernelBridge({ [nodeId]: { client: kernel.client, nodeView } });
    vi.spyOn(store, "bootstrap").mockResolvedValue(undefined as never);
    vi.spyOn(store, "loadBotThreadDetail").mockResolvedValue(undefined as never);
    vi.spyOn(store, "loadMemoryState").mockResolvedValue({
      pendingCount: 0,
      changes: [],
      whoami: { content: "", fullContent: "", updatedAt: now },
    } as never);
    const selectThreadSpy = vi.spyOn(store, "selectThread").mockResolvedValue(undefined as never);

    await act(async () => root.render(h(App)));

    // Step 1: Open right-side "文件" panel once so visitedModes.has("files") === true and non-preview FileDrawer stays mounted
    const filesModeBtn = host.querySelector<HTMLButtonElement>('[data-testid="top-right-mode-files"]');
    expect(filesModeBtn).toBeTruthy();
    await act(async () => filesModeBtn!.click());
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="file-drawer-root"]')).toBeTruthy();
    }, { timeout: 5000 });

    // Step 2: Open "总控助理" (BotShortcut) via Ctrl+K CommandPalette while non-preview FileDrawer remains hidden & mounted
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      const btn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("打开 / 收起总控助理"));
      expect(btn).toBeTruthy();
      btn!.click();
    }, { timeout: 5000 });

    // Step 3 (Forward DEF-1): 1st click on non-image link inside BotShortcut MUST render disk body immediately & preserve main selection/draft!
    let botFileBtn: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      const botSection = host.querySelector('section[aria-label="机器人常驻面板"]');
      botFileBtn = [...(botSection?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.includes("docs/总控初稿.md"));
      expect(botFileBtn).toBeTruthy();
    }, { timeout: 5000 });
    await act(async () => botFileBtn!.click());

    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="file-drawer-root"]')?.textContent).toContain(botFileToken);
    }, { timeout: 5000 });
    expect(selectThreadSpy).not.toHaveBeenCalledWith(nodeId, botSent.thread.threadId);
    expect(store.useWorkbench.getState().selected).toEqual({ nodeId, threadId: mainThread.threadId });
    expect(store.useWorkbench.getState().draftsByThread[mainDraftKey]).toBe(mainDraftText);

    // Step 4 (Reverse DEF-1): 1st click on non-image link inside main thread T_main MUST transition preview -> thread & render real disk body!
    let mainFileBtn: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      const mainMsg = host.querySelector('[data-item-id="def1-main-msg"]');
      mainFileBtn = [...(mainMsg?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.includes("docs/主窗正文.md"));
      expect(mainFileBtn).toBeTruthy();
    }, { timeout: 5000 });
    await act(async () => mainFileBtn!.click());

    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="file-drawer-root"]')?.textContent).toContain(mainFileToken);
    }, { timeout: 5000 });
  }, 25000);
});
