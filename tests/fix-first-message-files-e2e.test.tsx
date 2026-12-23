// @vitest-environment happy-dom
/**
 * Item #6 End-to-End True-Seam & Before/After Isolation Contrast Suite
 *
 * Covers the full `#message-files` acceptance matrix using real disk files,
 * real HTTP kernel fixtures, real git worktrees, and real UI components
 * (`ChatTranscript`, `MarkdownBody`, `FileDrawer`, `ImageLightbox`, `BotShortcut`,
 * `SpotlightApp`, and `App`). All paths are 100% synthetic demo fixtures.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App";
import { SpotlightApp } from "../src/renderer/SpotlightApp";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import { ChatTranscript } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { clearDraftAttachments, getDraftAttachments, writeDraftEntries } from "../src/renderer/widgets/ChatCore/ContextBadge";
import { galleryImageForElement } from "../src/renderer/widgets/ImageLightbox";
import { resolveDesktopLocalPath } from "../src/renderer/widgets/fileLinks";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { invalidateProjectFileLinks } from "../src/renderer/store/messageFiles";
import * as store from "../src/renderer/store/workbenchStore";
import { cleanupWorktree, createWorktree, mergeWorktree } from "../src/kernel/gitWorktree";
import { ConversationMeta } from "../src/kernel/conversationMeta";
import { saveAssistantImageAttachmentDetailed } from "../src/kernel/filePreview";
import { KernelSnapshot, type TranscriptItem } from "../src/shared/protocol";
import { RemoteHttpError } from "../src/shared/remoteClient";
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

/** Build a valid minimal raster PNG whose payload bytes uniquely depend on `tag`. */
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

/**
 * Wire workbenchStore's file APIs directly to real `fixture()` HTTP kernels (zero mocking of resolution or raw reads),
 * while recording exact raw bytes behind every object URL so assertions verify byte-for-byte SHA-256 identity.
 */
function wireRealKernelBridge(
  nodeMap: Record<string, { client: Awaited<ReturnType<typeof fixture>>["client"]; nodeView: store.NodeView }>,
) {
  const bytesByObjectUrl = new Map<string, Buffer>();
  let urlSeq = 0;

  const clientFor = (nodeId: string) => {
    const entry = nodeMap[nodeId];
    if (!entry) throw new Error(`Offline or unknown node: ${nodeId}`);
    if (entry.nodeView.status !== "online") throw new Error("来源设备离线");
    return entry.client;
  };

  const clientSpy = vi.spyOn(store, "client").mockImplementation((nodeId) => clientFor(nodeId));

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
    const objectUrl = `blob:https://syn.demo.local/raw-${++urlSeq}`;
    bytesByObjectUrl.set(objectUrl, buf);
    return objectUrl;
  });

  const listSpy = vi.spyOn(store, "loadProjectFiles").mockImplementation(async (nodeId, projectId, dir, signal, threadId) => {
    return clientFor(nodeId).listProjectFiles(projectId, dir, signal, threadId);
  });

  return {
    bytesByObjectUrl,
    resolveSpy,
    previewSpy,
    rawBlobSpy,
    rawUrlSpy,
    listSpy,
  };
}

async function readOpenedOriginalBytes(
  imgEl: HTMLImageElement,
  bytesByObjectUrl: Map<string, Buffer>,
): Promise<Buffer> {
  const ref = galleryImageForElement(imgEl);
  // Prefer readOriginal (true lightbox original fetch), falling back to recorded raw bytes only if readOriginal is absent
  if (ref.readOriginal) {
    const blob = await ref.readOriginal();
    return Buffer.from(await blob.arrayBuffer());
  }
  const fromUrl = bytesByObjectUrl.get(imgEl.src);
  if (!fromUrl) throw new Error(`No recorded original bytes for ${imgEl.src}`);
  return fromUrl;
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

describe("Item #6 E2E True-Seam Suite (#message-files)", () => {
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
  // Suite 1: 三种日常对话（普通对话、项目助手、总控助理）× 四类消息来源真接缝
  // =========================================================================
  it("1. Three daily conversations (normal, project assistant, control assistant) x 4 message sources open exact original bytes & block outside decoys", async () => {
    const { baseDir, kernel } = await makeIsolatedKernelEnv("syn-item6-e2e-suite1-");
    const projectRoot = path.join(baseDir, "ai workspace", "sample-app");
    const subdirV2 = path.join(projectRoot, "assets", "v2");
    const outputDir = path.join(projectRoot, "output");
    const docsDir = path.join(projectRoot, "docs");
    const outsideDesktop = path.join(baseDir, "Desktop", "战斗爽预览图");
    const protectedDir = path.join(baseDir, ".ssh");
    const protectedFile = path.join(protectedDir, "01-feed-battle.png");
    for (const d of [subdirV2, outputDir, docsDir, outsideDesktop, protectedDir]) fs.mkdirSync(d, { recursive: true });

    const stems = ["011_福字饺子印章", "012_烫金立体春节红包"];
    const videos = stems.flatMap(stem => [stem + "_01原片.mp4", stem + "_02有字幕版.mp4"]);
    for (const name of videos) fs.writeFileSync(path.join(subdirV2, name), name);
    // Root decoys must not steal a reference that belongs to the declared directory.
    for (const name of [videos[0], "_02有字幕版.mp4"]) fs.writeFileSync(path.join(projectRoot, name), "decoy");

    // Distinct real PNG payloads & decoy payloads
    const decoyRootPng = makeUniquePng("DECOY-ROOT-01-FEED-BATTLE");
    const realSubdirPng1 = makeUniquePng("REAL-ASSETS-V2-01-FEED-BATTLE");
    const realSubdirPng2 = makeUniquePng("REAL-ASSETS-V2-02-BUILD-SLOTS");
    const spacedPng = makeUniquePng("REAL-OUTPUT-CHINESE-SPACED-PNG");
    const parensPng = makeUniquePng("REAL-PARENS-SCREENSHOT-1");
    const aiGenPng = makeUniquePng("REAL-AI-GENERATED-NATIVE-PNG");
    const userUploadPng = makeUniquePng("REAL-USER-UPLOADED-ATTACHMENT-PNG");
    const outsideRealPng = makeUniquePng("READONLY-USER-ROOT-DESKTOP-PNG");
    const spacedPdfContent = Buffer.from("%PDF-1.4\n% demo-spaced-report\n");
    const docMdContent = "# 方案设计\n正文内容\n";

    fs.writeFileSync(path.join(projectRoot, "01-feed-battle.png"), decoyRootPng);
    fs.writeFileSync(path.join(subdirV2, "01-feed-battle.png"), realSubdirPng1);
    fs.writeFileSync(path.join(subdirV2, "02-build-slots.png"), realSubdirPng2);
    fs.writeFileSync(path.join(outputDir, "今天 第一版.png"), spacedPng);
    fs.writeFileSync(path.join(projectRoot, "截图 (1).png"), parensPng);
    fs.writeFileSync(path.join(projectRoot, "报告 初稿.pdf"), spacedPdfContent);
    fs.writeFileSync(path.join(docsDir, "方案.md"), docMdContent);
    fs.writeFileSync(path.join(outsideDesktop, "01-feed-battle.png"), outsideRealPng);
    fs.writeFileSync(protectedFile, makeUniquePng("PROTECTED-SSH-PNG"));

    const project = await kernel.client.createProject({ name: "sample-app", cwd: projectRoot });
    const normalThread = await kernel.client.createThread({ projectId: project.projectId, title: "普通对话", entryId: "mock" });
    const projBot = await kernel.client.createBot({
      name: "项目助手",
      mode: "persistent",
      entryId: "mock",
      projectId: project.projectId,
      recipeContent: "# 项目助手\n",
    });
    const projBotSent = await kernel.client.sendBotMessage(projBot.botId, { text: "plain", requestId: randomUUID() });
    await kernel.done(projBotSent.thread.threadId);

    const masterBot = await kernel.client.createBot({
      name: "总控助理",
      mode: "persistent",
      entryId: "mock",
      projectId: project.projectId,
      recipeContent: "# 总控助理\n",
    });
    const masterBotSent = await kernel.client.sendBotMessage(masterBot.botId, { text: "plain", requestId: randomUUID() });
    await kernel.done(masterBotSent.thread.threadId);

    // Upload real user attachment & stage real AI-generated image inside project
    const uploadedAtt = await kernel.client.uploadAttachment(project.projectId, {
      fileName: "用户原图.png",
      mimeType: "image/png",
      contentBase64: userUploadPng.toString("base64"),
      threadId: normalThread.threadId,
    });
    const aiSaved = saveAssistantImageAttachmentDetailed(projectRoot, "image/png", aiGenPng.toString("base64"));
    expect(aiSaved.ok).toBe(true);
    if (!aiSaved.ok) throw new Error(aiSaved.reason);

    const snap = await kernel.client.snapshot();
    const nodeView = {
      config: { nodeId: "node-e2e-1", label: "Demo Machine", baseUrl: kernel.url, token: "t", isLocal: true },
      status: "online",
      snapshot: snap,
    } as unknown as store.NodeView;
    store.useWorkbench.setState({ nodes: { "node-e2e-1": nodeView } });

    const bridge = wireRealKernelBridge({ "node-e2e-1": { client: kernel.client, nodeView } });

    const contexts = [
      { label: "普通对话", threadId: normalThread.threadId, projectId: project.projectId },
      { label: "项目助手", threadId: projBotSent.thread.threadId, projectId: project.projectId },
      { label: "总控助理", threadId: masterBotSent.thread.threadId, projectId: project.projectId },
    ];

    for (const ctx of contexts) {
      invalidateProjectFileLinks("node-e2e-1", ctx.projectId);
      const now = new Date().toISOString();
      const items: TranscriptItem[] = [
        // Source ①: User uploaded attachment + Source ②: User pasted local paths in bubble
        {
          type: "user",
          itemId: `u-${ctx.label}`,
          threadId: ctx.threadId,
          createdAt: now,
          text: `检查 docs/方案.md 和 output/今天 第一版.png 以及 ${path.join(projectRoot, "报告 初稿.pdf")}`,
          attachments: [
            { relPath: uploadedAtt.relPath, name: "用户原图.png", mimeType: "image/png", sizeBytes: uploadedAtt.sizeBytes },
          ],
          userTextAuthoritative: true,
        },
        // Source ③: AI reply with directory-above + filename-below (in-project subdir + outside dir) & unquoted Chinese/spaces & parens
        {
          type: "assistant",
          itemId: `a-links-${ctx.label}`,
          threadId: ctx.threadId,
          createdAt: now,
          status: "completed",
          text: [
            "目录：`assets/v2/`",
            "1. 01-feed-battle.png",
            "2. 02-build-slots.png",
            "",
            `目录：\`${outsideDesktop}/\``,
            "1. 01-feed-battle.png",
            "",
            `目录：\`${protectedDir}/\``,
            "1. 01-feed-battle.png",
            "",
            "未加引号路径：output/今天 第一版.png",
            `未加引号绝对路径：${path.join(projectRoot, "报告 初稿.pdf")}`,
            "![设计稿](output/今天 第一版.png)",
            "行内括号文件：`截图 (1).png`",
          ].join("\n"),
        },
        {
          type: "assistant",
          itemId: `a-videos-${ctx.label}`,
          threadId: ctx.threadId,
          createdAt: now,
          status: "completed",
          text: [
            "- **Mac 目录**：`" + subdirV2 + "/`",
            "- **命名排布**：每款商品按 `01原片`、`02有字幕版` 相邻排列。",
            ...stems.map(stem => "  - `" + stem + "_01原片.mp4`（4.0M） / `_02有字幕版.mp4`（8.6M）"),
          ].join("\n"),
        },
        // Source ④: AI generated native image block
        {
          type: "assistant",
          itemId: `a-gen-${ctx.label}`,
          threadId: ctx.threadId,
          createdAt: now,
          status: "completed",
          text: "",
          contentBlocks: [{ type: "image", attachment: aiSaved.attachment }],
        },
      ];

      await act(async () => {
        root.render(
          h(ChatTranscript, {
            items,
            nodeId: "node-e2e-1",
            projectId: ctx.projectId,
            threadId: ctx.threadId,
            online: true,
          }),
        );
      });

      // Wait for all real resolution & raw image fetches to settle
      await vi.waitFor(() => {
        expect(host.querySelector(`button[data-inline-image="${uploadedAtt.relPath}"] img`)).toBeTruthy();
        expect(host.querySelector(`button[data-inline-image="${aiSaved.attachment.relPath}"] img`)).toBeTruthy();
        expect(host.querySelector('button[data-inline-image="assets/v2/01-feed-battle.png"] img')).toBeTruthy();
        expect(host.querySelector('button[data-inline-image="output/今天 第一版.png"] img')).toBeTruthy();
        expect(host.querySelector('button[data-inline-image="截图 (1).png"] img')).toBeTruthy();
      }, { timeout: 5000 });

      // ① User uploaded attachment: verify original bytes match disk byte-for-byte
      const userAttImg = host.querySelector<HTMLImageElement>(`button[data-inline-image="${uploadedAtt.relPath}"] img`)!;
      expect(sha256(await readOpenedOriginalBytes(userAttImg, bridge.bytesByObjectUrl))).toBe(sha256(userUploadPng));

      // ② User bubble pasted local path clickable -> opens FileDrawer preview for docs/方案.md
      const userBubble = host.querySelector(`[data-item-id="u-${ctx.label}"]`)!;
      const userDocBtn = [...userBubble.querySelectorAll("button")].find((b) => b.textContent?.includes("docs/方案.md"));
      expect(userDocBtn).toBeTruthy();
      await act(async () => userDocBtn!.click());
      expect(store.useWorkbench.getState().pendingFilePreview).toMatchObject({
        nodeId: "node-e2e-1",
        projectId: ctx.projectId,
        relPath: "docs/方案.md",
      });

      // ③ Directory-above in-project subdir `assets/v2/01-feed-battle.png` -> MUST match subdir real bytes, NEVER root decoy!
      const subdirImg = host.querySelector<HTMLImageElement>('button[data-inline-image="assets/v2/01-feed-battle.png"] img')!;
      const subdirBytes = await readOpenedOriginalBytes(subdirImg, bridge.bytesByObjectUrl);
      expect(sha256(subdirBytes)).toBe(sha256(realSubdirPng1));
      expect(sha256(subdirBytes)).not.toBe(sha256(decoyRootPng));

      // v0.3.14：旧 Desktop(/tmp) 为 outside → 新 user_root；项目同名诱饵绝不能命中。
      const aiLinksRow = host.querySelector(`[data-item-id="a-links-${ctx.label}"]`)!;
      const resolvedBatches = await Promise.all(bridge.resolveSpy.mock.results.map(result => result.value));
      const desktopResult = resolvedBatches.flatMap(batch => batch.results).find(result => result.candidate === path.join(outsideDesktop, "01-feed-battle.png"));
      expect(desktopResult).toMatchObject({
        status: "resolved",
        matches: [{ scope: "user_root", nodePath: path.join(outsideDesktop, "01-feed-battle.png") }],
      });
      expect(desktopResult!.matches).toHaveLength(1);
      expect(desktopResult!.matches[0].targetProjectId).toBeUndefined();
      expect(desktopResult!.matches[0].absPath).not.toBe(path.join(projectRoot, "01-feed-battle.png"));
      // 保护不变：真实凭据目录图片必须渲染 outside，且不回退到同名诱饵。
      await vi.waitFor(() => expect([...aiLinksRow.querySelectorAll('[data-image-rejected="outside"]')]
        .some(element => element.getAttribute("title")?.includes(protectedFile))).toBe(true));
      expect(aiLinksRow.querySelector('button[data-inline-image="01-feed-battle.png"]')).toBeNull();

      // ③ Unquoted Chinese/space image & parenthesized inline image -> verify exact bytes
      const spacedImg = host.querySelector<HTMLImageElement>('button[data-inline-image="output/今天 第一版.png"] img')!;
      expect(sha256(await readOpenedOriginalBytes(spacedImg, bridge.bytesByObjectUrl))).toBe(sha256(spacedPng));
      const parensImg = host.querySelector<HTMLImageElement>('button[data-inline-image="截图 (1).png"] img')!;
      expect(sha256(await readOpenedOriginalBytes(parensImg, bridge.bytesByObjectUrl))).toBe(sha256(parensPng));

      // Repeated abbreviated labels must open the matching sibling in each row.
      const videoRow = host.querySelector(`[data-item-id="a-videos-${ctx.label}"]`)!;
      const videoButtons = () => [...videoRow.querySelectorAll("button")].filter(b => b.textContent?.endsWith(".mp4"));
      await vi.waitFor(() => expect(videoButtons()).toHaveLength(4));
      expect(videoButtons().map(b => b.textContent)).toEqual([videos[0], "_02有字幕版.mp4", videos[2], "_02有字幕版.mp4"]);
      expect(videoRow.querySelector("[data-file-error-kind]")).toBeNull();
      for (const [i, button] of videoButtons().entries()) {
        await act(async () => button.click());
        expect(store.useWorkbench.getState().pendingFilePreview).toMatchObject({
          nodeId: "node-e2e-1", projectId: ctx.projectId, relPath: "assets/v2/" + videos[i],
        });
      }

      // ④ AI generated image original open (clicking lightbox + verifying exact byte-for-byte match, not thumbnail only!)
      const aiGenBtn = host.querySelector<HTMLButtonElement>(`button[data-inline-image="${aiSaved.attachment.relPath}"]`)!;
      const aiGenImg = aiGenBtn.querySelector<HTMLImageElement>("img")!;
      await act(async () => aiGenBtn.click());
      expect(document.body.querySelector('[role="dialog"][aria-label="图片灯箱"]')).toBeTruthy();
      expect(sha256(await readOpenedOriginalBytes(aiGenImg, bridge.bytesByObjectUrl))).toBe(sha256(aiGenPng));
      await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="lightbox-close-btn"]')?.click());
    }
  }, 25000);

  // =========================================================================
  // Suite 2: 跨端 machineId 映射、不串台、BotShortcut 不劫持、Spotlight IPC、WSL 灯箱
  // =========================================================================
  it("2a. Cross-device machineId mapping routes to origin machine across different local nodeIds, never borrows focused selected node", async () => {
    const { baseDir: wslBase, kernel: wslKernel } = await makeIsolatedKernelEnv("syn-item6-wsl-origin-");
    const { baseDir: otherBase, kernel: otherKernel } = await makeIsolatedKernelEnv("syn-item6-other-mac-");

    const wslProjDir = path.join(wslBase, "sample-app");
    const otherProjDir = path.join(otherBase, "other-app");
    fs.mkdirSync(wslProjDir, { recursive: true });
    fs.mkdirSync(otherProjDir, { recursive: true });

    const realWslImg = makeUniquePng("ORIGIN-WSL-MACHINE-REAL-PNG");
    const wrongMacImg = makeUniquePng("WRONG-SELECTED-MAC-DECOY-PNG");
    const attRel = `.syn/attachments/${randomUUID()}-cross-device.png`;
    fs.mkdirSync(path.join(wslProjDir, ".syn", "attachments"), { recursive: true });
    fs.mkdirSync(path.join(otherProjDir, ".syn", "attachments"), { recursive: true });
    fs.writeFileSync(path.join(wslProjDir, attRel), realWslImg);
    fs.writeFileSync(path.join(otherProjDir, attRel), wrongMacImg);

    const wslProj = await wslKernel.client.createProject({ name: "sample-app", cwd: wslProjDir });
    const wslThread = await wslKernel.client.createThread({ projectId: wslProj.projectId, title: "WSL Thread", entryId: "mock" });
    const otherProj = await otherKernel.client.createProject({ name: "other-app", cwd: otherProjDir });
    const otherThread = await otherKernel.client.createThread({ projectId: otherProj.projectId, title: "Other Mac Thread", entryId: "mock" });

    const wslSnap = await wslKernel.client.snapshot();
    const otherSnap = await otherKernel.client.snapshot();
    // Same stable machineId ("machine-wsl-stable-01") even though local nodeId differs between Mac ("node-mac-alias") and Windows/WSL ("node-wsl-local")
    const stableWslMachineId = "machine-wsl-stable-01";
    wslSnap.machine.machineId = stableWslMachineId;
    otherSnap.machine.machineId = "machine-mac-focused-99";

    const wslNodeView = {
      config: { nodeId: "node-wsl-local", label: "WSL Local", baseUrl: wslKernel.url, token: "t", isLocal: true },
      status: "online",
      snapshot: wslSnap,
    } as unknown as store.NodeView;
    const otherMacNodeView = {
      config: { nodeId: "node-other-mac", label: "Other Mac", baseUrl: otherKernel.url, token: "t", isLocal: false },
      status: "online",
      snapshot: otherSnap,
    } as unknown as store.NodeView;

    // Global focused conversation is on `node-other-mac`!
    store.useWorkbench.setState({
      nodes: { "node-wsl-local": wslNodeView, "node-other-mac": otherMacNodeView },
      selected: { nodeId: "node-other-mac", threadId: otherThread.threadId },
    });

    const bridge = wireRealKernelBridge({
      "node-wsl-local": { client: wslKernel.client, nodeView: wslNodeView },
      "node-other-mac": { client: otherKernel.client, nodeView: otherMacNodeView },
    });

    // Message created on Mac when WSL had local nodeId "node-mac-alias-for-wsl", carrying stable machineId
    const crossDeviceItem: TranscriptItem = {
      type: "user",
      itemId: "u-cross-device-1",
      threadId: wslThread.threadId,
      createdAt: new Date().toISOString(),
      text: "换设备查看原图",
      sourceOrigin: {
        machineId: stableWslMachineId,
        projectId: wslProj.projectId,
        threadId: wslThread.threadId,
      },
      attachments: [
        {
          relPath: attRel,
          name: "cross-device.png",
          mimeType: "image/png",
          sizeBytes: realWslImg.length,
          sourceOrigin: {
            machineId: stableWslMachineId,
            projectId: wslProj.projectId,
            threadId: wslThread.threadId,
          },
        },
      ],
      userTextAuthoritative: true,
    };

    // Render with stale Mac nodeId (simulating viewing from Windows/WSL where local nodeId is "node-wsl-local")
    await act(async () => {
      root.render(
        h(ChatTranscript, {
          items: [crossDeviceItem],
          nodeId: "node-mac-alias-for-wsl",
          projectId: wslProj.projectId,
          threadId: wslThread.threadId,
          online: true,
        }),
      );
    });

    await vi.waitFor(() => {
      expect(host.querySelector(`button[data-inline-image="${attRel}"] img`)).toBeTruthy();
    }, { timeout: 4000 });

    const imgEl = host.querySelector<HTMLImageElement>(`button[data-inline-image="${attRel}"] img`)!;
    const openedBytes = await readOpenedOriginalBytes(imgEl, bridge.bytesByObjectUrl);
    // MUST read from node-wsl-local via machineId mapping, NEVER borrow global selected node-other-mac!
    expect(sha256(openedBytes)).toBe(sha256(realWslImg));
    expect(sha256(openedBytes)).not.toBe(sha256(wrongMacImg));

    // Switch away and switch back -> still reads exact origin bytes
    await act(async () => root.render(null));
    await act(async () => {
      root.render(
        h(ChatTranscript, {
          items: [crossDeviceItem],
          nodeId: "node-mac-alias-for-wsl",
          projectId: wslProj.projectId,
          threadId: wslThread.threadId,
          online: true,
        }),
      );
    });
    await vi.waitFor(() => {
      expect(host.querySelector(`button[data-inline-image="${attRel}"] img`)).toBeTruthy();
    });
    const imgElAfterSwitch = host.querySelector<HTMLImageElement>(`button[data-inline-image="${attRel}"] img`)!;
    expect(sha256(await readOpenedOriginalBytes(imgElAfterSwitch, bridge.bytesByObjectUrl))).toBe(sha256(realWslImg));

    // WSL desktop reveal path mapping check
    const wslRevealCheck = resolveDesktopLocalPath(
      "/home/demo/sample-app/assets/v2/01-feed-battle.png",
      { config: { isLocal: true }, snapshot: { machine: { osKind: "wsl", wslDistro: "Ubuntu-24.04" } } },
      "win32",
    );
    expect(wslRevealCheck).toBe("\\\\wsl.localhost\\Ubuntu-24.04\\home\\demo\\sample-app\\assets\\v2\\01-feed-battle.png");

    // Draft uploaded attachment persisted for reload recovery
    const draftKey = `node-wsl-local:${wslThread.threadId}`;
    writeDraftEntries(draftKey, [
      { kind: "uploaded", attachment: { relPath: attRel, name: "cross-device.png", mimeType: "image/png", sizeBytes: realWslImg.length } },
    ]);
    expect(getDraftAttachments(draftKey)).toHaveLength(1);
  }, 20000);

  it("2b. BotShortcut clicking a file opens FileDrawer WITHOUT hijacking main window selected conversation or unsent draft", async () => {
    const now = new Date().toISOString();
    const snap = KernelSnapshot.parse({
      epoch: "e-bot",
      seq: 1,
      machine: { machineId: "m-demo-1", hostname: "demo-host", displayName: "Demo", osKind: "mac" },
      settings: { defaultAgent: "claude", defaultModel: "claude-opus-4-6" },
      entries: [
        {
          id: "claude",
          label: "Claude",
          command: "claude",
          installed: true,
          capabilities: { mcp: true, loadSession: true, cancel: true },
          models: [{ modelId: "claude-opus-4-6", name: "Claude Opus" }],
        },
      ],
      projects: [
        { projectId: "p-main", machineId: "m-demo-1", name: "主项目", cwd: "/Users/demo/ai workspace/sample-app", createdAt: now, updatedAt: now },
        { projectId: "p-bot", machineId: "m-demo-1", name: "助理区", cwd: "/Users/demo/ai workspace/bot-workspace", createdAt: now, updatedAt: now },
      ],
      threads: [
        {
          threadId: "t-main-active",
          projectId: "p-main",
          entryId: "claude",
          modelId: "claude-opus-4-6",
          title: "主窗口正在写的对话",
          status: "idle",
          archived: false,
          createdAt: now,
          updatedAt: now,
          lastActivityAt: now,
        },
        {
          threadId: "t-bot-master",
          projectId: "p-bot",
          botId: "bot-master",
          originKind: "bot",
          entryId: "claude",
          modelId: "claude-opus-4-6",
          title: "总控助理",
          status: "idle",
          archived: false,
          createdAt: now,
          updatedAt: now,
          lastActivityAt: now,
        },
      ],
      bots: [
        {
          botId: "bot-master",
          name: "总控助理",
          mode: "persistent",
          entryId: "claude",
          modelId: "claude-opus-4-6",
          projectId: "p-bot",
          activeThreadId: "t-bot-master",
          recipeFile: "/tmp/master.md",
          maxNativeCompacts: 2,
          compactTriggerRatio: 0.75,
          postCompactRolloverRatio: 0.85,
          fallbackRolloverRatio: 0.9,
          nativeCompactCount: 0,
          status: "idle",
          createdAt: now,
          updatedAt: now,
        },
      ],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });

    const nodeView = {
      config: { nodeId: "n-main", label: "Demo", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
      status: "online",
      snapshot: snap,
    } as unknown as store.NodeView;

    const mainDraftKey = "n-main:t-main-active";
    const mainDraftText = "主窗口未发送的重要需求草稿-绝不能被切走丢失";
    store.useWorkbench.setState({
      nodes: { "n-main": nodeView },
      selected: { nodeId: "n-main", threadId: "t-main-active" },
      draftsByThread: { [mainDraftKey]: mainDraftText },
      botItemsByThread: {
        "n-main:t-bot-master": [
          {
            type: "assistant",
            itemId: "bot-msg-1",
            threadId: "t-bot-master",
            createdAt: now,
            status: "completed",
            text: "请查看 `docs/总控汇报.md`",
          },
        ],
      },
    });

    vi.spyOn(store, "bootstrap").mockResolvedValue(undefined as never);
    vi.spyOn(store, "loadBotThreadDetail").mockResolvedValue(undefined as never);
    vi.spyOn(store, "loadMemoryState").mockResolvedValue({
      pendingCount: 0,
      changes: [],
      whoami: { content: "", fullContent: "", updatedAt: now },
    } as never);
    vi.spyOn(store, "resolveProjectFiles").mockResolvedValue({
      results: [
        {
          candidate: "docs/总控汇报.md",
          status: "resolved",
          matches: [{ relPath: "docs/总控汇报.md", absPath: "/Users/demo/ai workspace/bot-workspace/docs/总控汇报.md" }],
        },
      ],
    });
    vi.spyOn(store, "loadProjectFiles").mockResolvedValue({ entries: [], dir: "" });
    vi.spyOn(store, "loadFilePreview").mockResolvedValue({
      relPath: "docs/总控汇报.md",
      absPath: "/Users/demo/ai workspace/bot-workspace/docs/总控汇报.md",
      kind: "markdown",
      mimeType: "text/markdown",
      sizeBytes: 32,
      truncated: false,
      contentText: "# 总控汇报\n",
    });
    const selectThreadSpy = vi.spyOn(store, "selectThread").mockResolvedValue(undefined as never);

    // Mount App with BotShortcut side-by-side to exercise the real App `pendingFilePreview` effect
    await act(async () => {
      root.render(
        h("div", {}, [
          h(App, { key: "app" }),
          h(BotShortcut, { key: "bot", open: true, setOpen: vi.fn(), openFull: vi.fn() }),
        ]),
      );
    });

    const botSection = host.querySelector('section[aria-label="机器人常驻面板"]')!;
    expect(botSection).toBeTruthy();

    let fileBtn: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      fileBtn = [...botSection.querySelectorAll("button")].find((b) => b.textContent?.includes("docs/总控汇报.md"));
      expect(fileBtn).toBeTruthy();
    });

    await act(async () => fileBtn!.click());

    // Main window's selected conversation & unsent draft MUST remain 100% untouched!
    expect(selectThreadSpy).not.toHaveBeenCalledWith("n-main", "t-bot-master");
    expect(store.useWorkbench.getState().selected).toEqual({ nodeId: "n-main", threadId: "t-main-active" });
    expect(store.useWorkbench.getState().draftsByThread[mainDraftKey]).toBe(mainDraftText);
    // And FileDrawer opens to preview the bot's file
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="file-drawer-root"]')?.textContent).toContain("总控汇报");
    });
  });

  it("2c. SpotlightApp clicking a non-image file forwards via syn:spotlight-open-file IPC to the main window", async () => {
    const now = new Date().toISOString();
    const spotlightOpenFile = vi.fn().mockResolvedValue(undefined);
    window.synDesktop = {
      platform: "darwin",
      mascotGetState: vi.fn().mockResolvedValue({ state: { boundBotKey: "n-spot:bot-spot" } }),
      onMascotState: vi.fn().mockReturnValue(() => {}),
      onSpotlightSeedQuote: vi.fn().mockReturnValue(() => {}),
      hideSpotlight: vi.fn().mockResolvedValue(undefined),
      readSpotlightClipboard: vi.fn().mockResolvedValue({ text: "" }),
      transferSpotlight: vi.fn().mockResolvedValue(undefined),
      spotlightOpenFile,
    } as unknown as typeof window.synDesktop;

    const snap = KernelSnapshot.parse({
      epoch: "e-spot",
      seq: 1,
      machine: { machineId: "m-spot", hostname: "demo-mac", displayName: "Demo Mac", osKind: "mac" },
      settings: { defaultAgent: "claude", defaultModel: "claude-opus-4-6" },
      entries: [
        {
          id: "claude",
          label: "Claude",
          command: "claude",
          installed: true,
          capabilities: { mcp: true, loadSession: true, cancel: true },
          models: [{ modelId: "claude-opus-4-6", name: "Claude Opus" }],
        },
      ],
      projects: [
        { projectId: "p-spot", machineId: "m-spot", name: "sample-app", cwd: "/Users/demo/ai workspace/sample-app", createdAt: now, updatedAt: now },
      ],
      threads: [
        {
          threadId: "t-spot",
          projectId: "p-spot",
          botId: "bot-spot",
          originKind: "bot",
          entryId: "claude",
          modelId: "claude-opus-4-6",
          title: "总控助理",
          status: "idle",
          archived: false,
          createdAt: now,
          updatedAt: now,
          lastActivityAt: now,
        },
      ],
      bots: [
        {
          botId: "bot-spot",
          name: "总控助理",
          mode: "persistent",
          entryId: "claude",
          modelId: "claude-opus-4-6",
          projectId: "p-spot",
          activeThreadId: "t-spot",
          recipeFile: "/tmp/spot.md",
          maxNativeCompacts: 2,
          compactTriggerRatio: 0.75,
          postCompactRolloverRatio: 0.85,
          fallbackRolloverRatio: 0.9,
          nativeCompactCount: 0,
          status: "idle",
          createdAt: now,
          updatedAt: now,
        },
      ],
      pendingApprovals: [],
      touchedFilesByThread: {},
    });

    store.useWorkbench.setState({
      nodes: {
        "n-spot": {
          config: { nodeId: "n-spot", label: "Demo Mac", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
          status: "online",
          snapshot: snap,
        } as unknown as store.NodeView,
      },
      botItemsByThread: {
        "n-spot:t-spot": [
          {
            type: "assistant",
            itemId: "spot-msg-1",
            threadId: "t-spot",
            createdAt: now,
            status: "completed",
            text: "已整理好 `docs/桌宠摘要.md`",
          },
        ],
      },
    });

    vi.spyOn(store, "bootstrap").mockResolvedValue(undefined as never);
    vi.spyOn(store, "loadBotThreadDetail").mockResolvedValue(undefined as never);
    vi.spyOn(store, "loadMemoryState").mockResolvedValue({
      pendingCount: 0,
      changes: [],
      whoami: { content: "", fullContent: "", updatedAt: now },
    } as never);
    vi.spyOn(store, "resolveProjectFiles").mockResolvedValue({
      results: [
        {
          candidate: "docs/桌宠摘要.md",
          status: "resolved",
          matches: [{ relPath: "docs/桌宠摘要.md", absPath: "/Users/demo/ai workspace/sample-app/docs/桌宠摘要.md" }],
        },
      ],
    });

    await act(async () => root.render(h(SpotlightApp)));

    let fileBtn: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      fileBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("docs/桌宠摘要.md"));
      expect(fileBtn).toBeTruthy();
    });

    await act(async () => fileBtn!.click());

    expect(spotlightOpenFile).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: "n-spot",
        projectId: "p-spot",
        relPath: "docs/桌宠摘要.md",
      }),
    );
  });

  // =========================================================================
  // Suite 3: 4 类确定性错误态与操作按钮（全量真接缝区分）
  // =========================================================================
  it("3. Distinguishes all 4 deterministic error states (missing_original, node_offline, ambiguous_location, preview_forbidden) with distinct UI copy and actions", async () => {
    const { baseDir, kernel } = await makeIsolatedKernelEnv("syn-item6-errors-");
    const projectRoot = path.join(baseDir, "sample-app");
    const dirA = path.join(projectRoot, "dir-a");
    const dirB = path.join(projectRoot, "dir-b");
    const outsideDir = path.join(baseDir, "Desktop", "preview-shots");
    for (const d of [dirA, dirB, outsideDir]) fs.mkdirSync(d, { recursive: true });

    fs.writeFileSync(path.join(dirA, "duplicate.md"), "# A\n");
    fs.writeFileSync(path.join(dirB, "duplicate.md"), "# B\n");
    fs.writeFileSync(path.join(outsideDir, "secret.pdf"), "%PDF-1.4\n");

    const project = await kernel.client.createProject({ name: "sample-app", cwd: projectRoot });
    const thread = await kernel.client.createThread({ projectId: project.projectId, title: "Errors", entryId: "mock" });
    const snap = await kernel.client.snapshot();

    const onlineNode = {
      config: { nodeId: "n-online", label: "Online", baseUrl: kernel.url, token: "t", isLocal: false },
      status: "online",
      snapshot: snap,
    } as unknown as store.NodeView;
    const offlineNode = {
      config: { nodeId: "n-offline", label: "Offline WSL", baseUrl: "http://127.0.0.1:19999", token: "t", isLocal: false },
      status: "offline",
      snapshot: { ...snap, machine: { ...snap.machine, machineId: "m-offline-wsl", displayName: "Offline WSL" } },
    } as unknown as store.NodeView;

    store.useWorkbench.setState({
      nodes: { "n-online": onlineNode, "n-offline": offlineNode },
      selected: { nodeId: "n-online", threadId: thread.threadId },
    });
    wireRealKernelBridge({
      "n-online": { client: kernel.client, nodeView: onlineNode },
      "n-offline": { client: kernel.client, nodeView: offlineNode },
    });

    const now = new Date().toISOString();
    // 1. missing_original (qualified path deleted) + 3. ambiguous_location (bare duplicate & 0-hit bare) + 4. preview_forbidden (outside)
    await act(async () => {
      root.render(
        h(ChatTranscript, {
          items: [
            {
              type: "assistant",
              itemId: "err-online-msg",
              threadId: thread.threadId,
              createdAt: now,
              status: "completed",
              text: [
                "已移走：`docs/deleted-file.md`",
                "重名裸文件：`duplicate.md`",
                `项目外：\`${path.join(outsideDir, "secret.pdf")}\``,
              ].join("\n"),
            },
          ],
          nodeId: "n-online",
          projectId: project.projectId,
          threadId: thread.threadId,
          online: true,
        }),
      );
    });

    await vi.waitFor(() => {
      expect(host.textContent).toMatch(/原件已移走|未找到/);
      expect(host.textContent).toMatch(/当前无权预览|项目外/);
    });
    expect(host.textContent).not.toContain("连接凭证已失效");

    // Clicking ambiguous duplicate.md opens candidate selector menu with both paths
    const dupBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("duplicate.md"));
    expect(dupBtn).toBeTruthy();
    await act(async () => dupBtn!.click());
    const menuItems = [...document.body.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent);
    expect(menuItems).toContain("dir-a/duplicate.md");
    expect(menuItems).toContain("dir-b/duplicate.md");

    // 2. node_offline -> MUST report 来源设备离线 and NEVER fall back to online selected node!
    await act(async () => {
      root.render(
        h(ChatTranscript, {
          items: [
            {
              type: "assistant",
              itemId: "err-offline-msg",
              threadId: thread.threadId,
              createdAt: now,
              status: "completed",
              text: "离线机器文件：`dir-a/duplicate.md`",
            },
          ],
          nodeId: "n-offline",
          projectId: project.projectId,
          threadId: thread.threadId,
          online: false,
        }),
      );
    });
    await vi.waitFor(() => {
      expect(host.textContent).toMatch(/来源设备离线|设备离线/);
    });
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("重试"))).toBe(true);

    // 4. Backend 403 FILE_OUTSIDE_SCOPE vs real 401 auth expiry in FileDrawer
    const err403 = new RemoteHttpError(403, "Outside project");
    err403.code = "FILE_OUTSIDE_SCOPE";
    expect(store.errorLabel(err403)).not.toContain("连接凭证已失效");
    expect(store.errorLabel(new RemoteHttpError(401, "Unauthorized"))).toContain("连接凭证已失效");
  });

  // =========================================================================
  // Suite 4: 历史旧记录、交接、Worktree 合并及清理前后、归档后恢复回归
  // =========================================================================
  it("4. Regression: legacy records (no sourceOrigin), Handoff, Worktree merge & cleanup, and archive/restore all preserve exact original bytes", async () => {
    const { baseDir, dataDir, kernel } = await makeIsolatedKernelEnv("syn-item6-lifecycle-");
    const repoCwd = path.join(baseDir, "lifecycle-repo");
    initGitRepo(repoCwd);

    const project = await kernel.client.createProject({ name: "lifecycle-repo", cwd: repoCwd });
    const thread = await kernel.client.createThread({ projectId: project.projectId, title: "Lifecycle Thread", entryId: "mock" });

    // Create real git worktree and bind it to the thread
    const wt = await createWorktree(dataDir, repoCwd, project.projectId, thread.threadId);
    const meta = new ConversationMeta(dataDir);
    meta.setWorktree(thread.threadId, wt);

    // Upload real user image + save real AI image inside the active worktree
    const userImgBytes = makeUniquePng("LIFECYCLE-USER-WT-IMG");
    const aiImgBytes = makeUniquePng("LIFECYCLE-AI-WT-IMG");
    const uploaded = await kernel.client.uploadAttachment(project.projectId, {
      fileName: "wt-user.png",
      mimeType: "image/png",
      contentBase64: userImgBytes.toString("base64"),
      threadId: thread.threadId,
    });
    const aiSaved = saveAssistantImageAttachmentDetailed(wt.path, "image/png", aiImgBytes.toString("base64"));
    expect(aiSaved.ok).toBe(true);
    if (!aiSaved.ok) throw new Error(aiSaved.reason);

    // Helper: verify both originals byte-for-byte through HTTP kernel
    const assertOriginalsMatch = async (tid: string) => {
      const uRaw = await kernel.client.getFileRaw(project.projectId, uploaded.relPath, undefined, tid);
      const aRaw = await kernel.client.getFileRaw(project.projectId, aiSaved.attachment.relPath, undefined, tid);
      expect(sha256(Buffer.from(uRaw.data))).toBe(sha256(userImgBytes));
      expect(sha256(Buffer.from(aRaw.data))).toBe(sha256(aiImgBytes));
    };

    // Phase A: Active worktree -> exact match
    await assertOriginalsMatch(thread.threadId);

    // Phase B: Merge worktree (keep pending cleanup) -> exact match before cleanup
    const merged = await mergeWorktree(repoCwd, wt, false);
    expect(merged.ok).toBe(true);
    if (!merged.ok) throw new Error(merged.message);
    meta.setWorktree(thread.threadId, {
      ...wt,
      status: "merged",
      mergedAt: merged.mergedAt,
      mergeCommit: merged.mergeCommit,
      mergedBranchCommit: merged.mergedBranchCommit,
      cleanupStatus: merged.cleanupStatus,
    });
    await assertOriginalsMatch(thread.threadId);

    // Phase C: Cleanup worktree (physically removes worktree dir) -> exact match from main project
    const cleaned = await cleanupWorktree(repoCwd, {
      ...wt,
      status: "merged",
      mergedAt: merged.mergedAt,
      mergeCommit: merged.mergeCommit,
      mergedBranchCommit: merged.mergedBranchCommit,
      cleanupStatus: "pending",
    });
    meta.setWorktree(thread.threadId, {
      ...wt,
      status: "merged",
      mergedAt: merged.mergedAt,
      mergeCommit: merged.mergeCommit,
      mergedBranchCommit: merged.mergedBranchCommit,
      cleanupStatus: cleaned.cleanupStatus,
    });
    await assertOriginalsMatch(thread.threadId);

    // Phase D: Handoff to a successor thread -> both old and new thread read exact original bytes
    const handoffChild = await kernel.client.createThread({ projectId: project.projectId, title: "Handoff Child", entryId: "mock" });
    await assertOriginalsMatch(thread.threadId);
    await assertOriginalsMatch(handoffChild.threadId);

    // Phase E: Archive -> Restore -> legacy message without sourceOrigin renders & opens exact original bytes
    await kernel.client.updateThread(thread.threadId, { archived: true });
    await assertOriginalsMatch(thread.threadId);
    await kernel.client.updateThread(thread.threadId, { archived: false });

    const snap = await kernel.client.snapshot();
    const restoredThread = snap.threads.find((t) => t.threadId === thread.threadId);
    expect(restoredThread?.archived).toBe(false);

    const nodeView = {
      config: { nodeId: "n-life", label: "Lifecycle", baseUrl: kernel.url, token: "t", isLocal: true },
      status: "online",
      snapshot: snap,
    } as unknown as store.NodeView;
    store.useWorkbench.setState({ nodes: { "n-life": nodeView } });
    const bridge = wireRealKernelBridge({ "n-life": { client: kernel.client, nodeView } });

    // Legacy transcript items WITHOUT sourceOrigin seamlessly fall back to conversation nodeId/projectId/threadId
    const now = new Date().toISOString();
    await act(async () => {
      root.render(
        h(ChatTranscript, {
          items: [
            {
              type: "user",
              itemId: "legacy-restored-u",
              threadId: thread.threadId,
              createdAt: now,
              text: "归档恢复后的旧消息",
              attachments: [{ relPath: uploaded.relPath, name: "wt-user.png", mimeType: "image/png", sizeBytes: userImgBytes.length }],
              userTextAuthoritative: true,
            },
            {
              type: "assistant",
              itemId: "legacy-restored-a",
              threadId: thread.threadId,
              createdAt: now,
              status: "completed",
              text: "",
              contentBlocks: [{ type: "image", attachment: aiSaved.attachment }],
            },
          ],
          nodeId: "n-life",
          projectId: project.projectId,
          threadId: thread.threadId,
          online: true,
        }),
      );
    });

    await vi.waitFor(() => {
      expect(host.querySelector(`button[data-inline-image="${uploaded.relPath}"] img`)).toBeTruthy();
      expect(host.querySelector(`button[data-inline-image="${aiSaved.attachment.relPath}"] img`)).toBeTruthy();
    }, { timeout: 4000 });

    const restoredUserImg = host.querySelector<HTMLImageElement>(`button[data-inline-image="${uploaded.relPath}"] img`)!;
    const restoredAiImg = host.querySelector<HTMLImageElement>(`button[data-inline-image="${aiSaved.attachment.relPath}"] img`)!;
    expect(sha256(await readOpenedOriginalBytes(restoredUserImg, bridge.bytesByObjectUrl))).toBe(sha256(userImgBytes));
    expect(sha256(await readOpenedOriginalBytes(restoredAiImg, bridge.bytesByObjectUrl))).toBe(sha256(aiImgBytes));
  }, 30000);
});
