// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { KernelSnapshot } from "../src/shared/protocol";
import * as store from "../src/renderer/store/workbenchStore";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { App } from "../src/renderer/App";
import { FileDrawer } from "../src/renderer/widgets/FileDrawer";
import { ensureTestStorage } from "./testStorage";

const nowIso = "2026-12-13T18:00:00.000Z";
const times = { createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso };

function makeNode(opts: {
  nodeId: string;
  label: string;
  osKind: "mac" | "linux" | "win" | "wsl";
  isLocal: boolean;
  cwd: string;
  wslDistro?: string;
}): store.NodeView {
  const snapshot = KernelSnapshot.parse({
    epoch: "e1",
    seq: 1,
    machine: {
      machineId: opts.nodeId,
      hostname: `${opts.nodeId}.local`,
      displayName: opts.label,
      osKind: opts.osKind,
      ...(opts.wslDistro ? { wslDistro: opts.wslDistro } : {}),
    },
    settings: { defaultAgent: "claude", defaultModel: "claude-opus-4-6", defaultPermissionMode: "ask" },
    entries: [
      {
        id: "claude",
        label: "Claude Code",
        command: "claude",
        installed: true,
        automationAllowed: true,
        capabilities: { nativeCompact: true, mcp: true, loadSession: true, cancel: true },
        models: [{ modelId: "claude-opus-4-6", name: "Claude Opus 4.6" }],
      },
    ],
    projects: [{ projectId: "p1", machineId: opts.nodeId, name: "Syn项目", cwd: opts.cwd, isSystem: false, ...times }],
    threads: [
      {
        threadId: "t1",
        title: "文件管理验证",
        projectId: "p1",
        entryId: "claude",
        modelId: "claude-opus-4-6",
        status: "idle",
        archived: false,
        ...times,
      },
    ],
    bots: [],
    pendingApprovals: [],
    touchedFilesByThread: {
      t1: [{ relPath: "src/App.tsx", action: "modified", threadId: "t1", updatedAt: nowIso }],
    },
  });
  return {
    config: { nodeId: opts.nodeId, label: opts.label, baseUrl: "http://127.0.0.1:4771", token: "tok", isLocal: opts.isLocal },
    status: "online",
    snapshot,
  };
}

let root: Root;
let host: HTMLDivElement;
const initialState = store.useWorkbench.getState();
const origDesktop = window.synDesktop;
const origClipboard = navigator.clipboard;

beforeEach(() => {
  ensureTestStorage();
  localStorage.clear();
  clearResourceStore();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  localStorage.clear();
  clearResourceStore();
  store.useWorkbench.setState(initialState, true);
  window.synDesktop = origDesktop;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderEl(el: React.ReactElement) {
  await act(async () => root.render(el));
  await act(async () => {});
}

async function clickEl(el: Element | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
  await act(async () => {});
}

async function contextMenuOn(el: Element | null | undefined, x = 120, y = 160) {
  expect(el).toBeTruthy();
  await act(async () => {
    el!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  });
  await act(async () => {});
}

async function fillInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {});
}

async function fillTextarea(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {});
}

async function pressKey(target: EventTarget, key: string) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  await act(async () => {});
}

function menuItemLabels(): string[] {
  const menu = document.body.querySelector('[data-testid="file-context-menu"]');
  expect(menu).toBeTruthy();
  expect(menu!.querySelectorAll('[role="menu"]').length).toBe(0);
  return [...menu!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].map(
    (b) => b.querySelector("span")?.textContent?.trim() ?? "",
  );
}

function menuItemButton(id: string): HTMLButtonElement | null {
  return document.body.querySelector<HTMLButtonElement>(`[data-testid="file-context-menu"] [data-file-menu-item="${id}"]`);
}

function mockStandardProjectApis(node: store.NodeView) {
  store.useWorkbench.setState({
    nodes: { [node.config.nodeId]: node },
    selected: { nodeId: node.config.nodeId, threadId: "t1" },
  });
  const listSpy = vi.spyOn(store, "loadProjectFiles").mockImplementation(async (_n, _p, dir) => {
    if (dir === "src") {
      return {
        dir: "src",
        entries: [{ name: "App.tsx", relPath: "src/App.tsx", isDir: false, sizeBytes: 1200 }],
      };
    }
    return {
      dir: "",
      entries: [
        { name: "src", relPath: "src", isDir: true },
        { name: "README.md", relPath: "README.md", isDir: false, sizeBytes: 512 },
        { name: "report.pdf", relPath: "report.pdf", isDir: false, sizeBytes: 1024 },
      ],
    };
  });
  const searchSpy = vi.spyOn(store, "searchProjectFiles").mockResolvedValue({
    query: "App",
    truncated: false,
    matches: [{ relPath: "src/App.tsx", name: "App.tsx", dir: "src", sizeBytes: 1200, score: 100 }],
  });
  const gitSpy = vi.spyOn(store, "loadProjectGitStatus").mockResolvedValue({
    isGitRepo: true,
    cwd: node.snapshot!.projects[0].cwd,
    branch: "main",
    truncated: false,
    files: [{ relPath: "src/App.tsx", status: "M", staged: false, unstaged: true }],
  });
  const previewSpy = vi.spyOn(store, "loadFilePreview").mockImplementation(async (_n, _p, relPath) => ({
    relPath,
    absPath: `${node.snapshot!.projects[0].cwd}/${relPath}`,
    kind: "text",
    mimeType: "text/plain",
    sizeBytes: 256,
    truncated: false,
    contentText: Array.from({ length: 40 }, (_, i) => `line ${i + 1}: ${relPath}`).join("\n"),
  }));
  const diffSpy = vi.spyOn(store, "loadFileDiff").mockResolvedValue({
    isGitRepo: true,
    relPath: "src/App.tsx",
    hasDiff: true,
    unifiedDiff: "--- a/src/App.tsx\n+++ b/src/App.tsx\n@@ -1 +1 @@\n-old\n+new",
    truncated: false,
    lines: [
      { kind: "del", oldLine: 1, newLine: null, text: "old" },
      { kind: "add", oldLine: null, newLine: 1, text: "new" },
    ],
  });
  return { listSpy, searchSpy, gitSpy, previewSpy, diffSpy };
}

describe("Phase 1B-W2: FileDrawer context menu, mutations, cross-machine & workspace expand", () => {
  it("1. Tree, search results, git changes & blank area share flat menus in exact 6/5/5 order with Mac/Win labels", async () => {
    const macNode = makeNode({ nodeId: "n-mac", label: "Mac主力机", osKind: "mac", isLocal: true, cwd: "/Users/dev/repo" });
    const { previewSpy } = mockStandardProjectApis(macNode);
    window.synDesktop = { platform: "darwin" } as unknown as typeof origDesktop;

    await renderEl(h(FileDrawer, { node: macNode, thread: macNode.snapshot!.threads[0] }));
    await vi.waitFor(() => expect(host.querySelector('[data-project-file="README.md"]')).toBeTruthy());

    // 1a. Tree file menu (without opening preview)
    await contextMenuOn(host.querySelector('[data-project-file="README.md"]'));
    expect(menuItemLabels()).toEqual(["用系统应用打开", "在访达中显示", "复制文件", "复制路径", "重命名", "移入回收站"]);
    expect(previewSpy).not.toHaveBeenCalled();

    // Esc closes context menu
    await pressKey(window, "Escape");
    expect(document.body.querySelector('[data-testid="file-context-menu"]')).toBeNull();

    // 1b. Tree folder menu
    await contextMenuOn(host.querySelector('[data-project-file="src"]'));
    expect(menuItemLabels()).toEqual(["在访达中打开", "复制文件夹", "复制路径", "重命名", "移入回收站"]);

    // Click outside closes context menu
    await act(async () => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(document.body.querySelector('[data-testid="file-context-menu"]')).toBeNull();

    // 1c. Blank area menu
    await contextMenuOn(host.querySelector('[data-testid="file-drawer-list-pane"]'));
    expect(menuItemLabels()).toEqual(["新建文件", "新建文件夹", "粘贴", "打开当前文件夹", "刷新"]);
    await pressKey(window, "Escape");

    // 1d. Search result file menu
    vi.useFakeTimers();
    const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="项目相对路径"]')!;
    await fillInput(searchInput, "App");
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    vi.useRealTimers();
    await vi.waitFor(() => expect(host.querySelector('[data-search-file="src/App.tsx"]')).toBeTruthy());
    await contextMenuOn(host.querySelector('[data-search-file="src/App.tsx"]'));
    expect(menuItemLabels()).toEqual(["用系统应用打开", "在访达中显示", "复制文件", "复制路径", "重命名", "移入回收站"]);
    expect(previewSpy).not.toHaveBeenCalled();
    await pressKey(window, "Escape");

    // 1e. Git changes file menu
    await clickEl([...host.querySelectorAll("button")].find((b) => b.textContent?.includes("本轮改动")));
    await vi.waitFor(() => expect(host.querySelector('[data-git-changed="src/App.tsx"]')).toBeTruthy());
    await contextMenuOn(host.querySelector('[data-git-changed="src/App.tsx"]'));
    expect(menuItemLabels()).toEqual(["用系统应用打开", "在访达中显示", "复制文件", "复制路径", "重命名", "移入回收站"]);
    expect(previewSpy).not.toHaveBeenCalled();
    await pressKey(window, "Escape");

    // 1f. Windows platform labels switch automatically to 资源管理器
    const winNode = makeNode({ nodeId: "n-win", label: "Win主机", osKind: "win", isLocal: true, cwd: "C:\\workspace\\repo" });
    mockStandardProjectApis(winNode);
    window.synDesktop = { platform: "win32" } as unknown as typeof origDesktop;
    await renderEl(h(FileDrawer, { node: winNode, thread: winNode.snapshot!.threads[0] }));
    await clickEl([...host.querySelectorAll("button")].find((b) => b.textContent?.includes("项目文件")));
    await fillInput(host.querySelector<HTMLInputElement>('input[aria-label="项目相对路径"]')!, "");
    await vi.waitFor(() => expect(host.querySelector('[data-project-file="README.md"]')).toBeTruthy());

    await contextMenuOn(host.querySelector('[data-project-file="README.md"]'));
    expect(menuItemLabels()).toEqual(["用系统应用打开", "在资源管理器中显示", "复制文件", "复制路径", "重命名", "移入回收站"]);
    await pressKey(window, "Escape");

    await contextMenuOn(host.querySelector('[data-project-file="src"]'));
    expect(menuItemLabels()).toEqual(["在资源管理器中打开", "复制文件夹", "复制路径", "重命名", "移入回收站"]);
  });

  it("2. Inline create file/folder and rename support Enter submit, Esc cancel, refresh & selected sync", async () => {
    const macNode = makeNode({ nodeId: "n-mac", label: "Mac主机", osKind: "mac", isLocal: true, cwd: "/Users/dev/repo" });
    const { listSpy } = mockStandardProjectApis(macNode);
    window.synDesktop = { platform: "darwin" } as unknown as typeof origDesktop;
    const mutateSpy = vi.spyOn(store, "mutateProjectFile").mockImplementation(async (_n, _p, req) => {
      if (req.op === "create_file") return { ok: true, op: "create_file", relPath: req.name };
      if (req.op === "create_dir") return { ok: true, op: "create_dir", relPath: req.name };
      if (req.op === "rename") return { ok: true, op: "rename", relPath: `src/${req.newName}` };
      return { ok: true, op: req.op };
    });

    await renderEl(h(FileDrawer, { node: macNode, thread: macNode.snapshot!.threads[0] }));
    await vi.waitFor(() => expect(host.querySelector('[data-project-file="README.md"]')).toBeTruthy());

    // Create file -> Esc cancels without mutating
    await contextMenuOn(host.querySelector('[data-testid="file-drawer-list-pane"]'));
    await clickEl(menuItemButton("create-file"));
    const createInput = host.querySelector<HTMLInputElement>('[data-testid="file-inline-create-input"]')!;
    expect(createInput).toBeTruthy();
    await fillInput(createInput, "draft.txt");
    await pressKey(createInput, "Escape");
    expect(host.querySelector('[data-testid="file-inline-create-input"]')).toBeNull();
    expect(mutateSpy).not.toHaveBeenCalled();

    // Create file -> Enter submits and refreshes directory
    const callsBeforeCreate = listSpy.mock.calls.length;
    await contextMenuOn(host.querySelector('[data-testid="file-drawer-list-pane"]'));
    await clickEl(menuItemButton("create-file"));
    const createFileInput = host.querySelector<HTMLInputElement>('[data-testid="file-inline-create-input"]')!;
    await fillInput(createFileInput, "notes.md");
    await pressKey(createFileInput, "Enter");
    expect(mutateSpy).toHaveBeenCalledWith("n-mac", "p1", {
      op: "create_file",
      dirRelPath: "",
      name: "notes.md",
      threadId: undefined,
    });
    expect(listSpy.mock.calls.length).toBeGreaterThan(callsBeforeCreate);

    // Create folder -> Enter submits
    await contextMenuOn(host.querySelector('[data-testid="file-drawer-list-pane"]'));
    await clickEl(menuItemButton("create-dir"));
    const createDirInput = host.querySelector<HTMLInputElement>('[data-testid="file-inline-create-input"]')!;
    await fillInput(createDirInput, "docs");
    await pressKey(createDirInput, "Enter");
    expect(mutateSpy).toHaveBeenCalledWith("n-mac", "p1", {
      op: "create_dir",
      dirRelPath: "",
      name: "docs",
      threadId: undefined,
    });

    // Expand src, open src/App.tsx in expanded view, then rename src/App.tsx -> Main.tsx and check selected sync
    await clickEl(host.querySelector('[data-project-file="src"]'));
    await vi.waitFor(() => expect(host.querySelector('[data-project-file="src/App.tsx"]')).toBeTruthy());

    await renderEl(h(FileDrawer, { node: macNode, thread: macNode.snapshot!.threads[0], expanded: true }));
    await clickEl(host.querySelector('[data-project-file="src/App.tsx"]'));
    expect(host.querySelector('[data-testid="file-drawer-preview-pane"]')?.textContent).toContain("src/App.tsx");

    await contextMenuOn(host.querySelector('[data-project-file="src/App.tsx"]'));
    await clickEl(menuItemButton("rename"));
    const renameInput = host.querySelector<HTMLInputElement>('[data-testid="file-inline-rename-input"]')!;
    expect(renameInput).toBeTruthy();
    expect(renameInput.selectionStart).toBe(0);
    expect(renameInput.selectionEnd).toBe(3); // "App" selected before ".tsx"
    await fillInput(renameInput, "Main.tsx");
    await pressKey(renameInput, "Enter");

    expect(mutateSpy).toHaveBeenCalledWith("n-mac", "p1", {
      op: "rename",
      relPath: "src/App.tsx",
      newName: "Main.tsx",
      threadId: undefined,
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="file-drawer-preview-pane"]')?.textContent).toContain("src/Main.tsx");
    });
  });

  it("3. Trash uses OS trash first and opens explicit permanent-delete modal when requiresPermanentConfirm is returned", async () => {
    const remoteNode = makeNode({ nodeId: "n-remote", label: "构建服务器", osKind: "linux", isLocal: false, cwd: "/srv/repo" });
    mockStandardProjectApis(remoteNode);
    window.synDesktop = { platform: "darwin" } as unknown as typeof origDesktop;
    const toastSuccess = vi.spyOn(toast, "success");

    const mutateSpy = vi
      .spyOn(store, "mutateProjectFile")
      .mockResolvedValueOnce({ ok: true, op: "trash", trashedVia: "os_trash" })
      .mockResolvedValueOnce({
        ok: false,
        op: "trash",
        requiresPermanentConfirm: true,
        reason: "网络挂载目录没有系统回收站",
      })
      .mockResolvedValueOnce({ ok: true, op: "trash", trashedVia: "permanent" });

    await renderEl(h(FileDrawer, { node: remoteNode, thread: remoteNode.snapshot!.threads[0] }));
    await vi.waitFor(() => expect(host.querySelector('[data-project-file="README.md"]')).toBeTruthy());

    // 3a. Normal OS trash (cross-machine shows machine label in toast)
    await contextMenuOn(host.querySelector('[data-project-file="README.md"]'));
    await clickEl(menuItemButton("trash"));
    expect(mutateSpy).toHaveBeenNthCalledWith(1, "n-remote", "p1", {
      op: "trash",
      relPath: "README.md",
      threadId: undefined,
    });
    expect(toastSuccess).toHaveBeenCalledWith("已移入 构建服务器 回收站");
    expect(document.body.querySelector('[data-testid="file-permanent-delete-modal"]')).toBeNull();

    // 3b. requiresPermanentConfirm === true -> independent modal opens, allowPermanent is NOT sent yet
    await contextMenuOn(host.querySelector('[data-project-file="src"]'));
    await clickEl(menuItemButton("trash"));
    expect(mutateSpy).toHaveBeenCalledTimes(2);
    const modal = document.body.querySelector('[data-testid="file-permanent-delete-modal"]');
    expect(modal).toBeTruthy();
    expect(modal!.textContent).toContain("此位置不支持移入回收站，确认后将永久删除且不可恢复");
    expect(modal!.textContent).toContain("构建服务器");

    // 3c. Clicking 永久删除 confirms and sends allowPermanent: true
    await clickEl(document.body.querySelector('[data-testid="file-permanent-delete-confirm"]'));
    expect(mutateSpy).toHaveBeenNthCalledWith(3, "n-remote", "p1", {
      op: "trash",
      relPath: "src",
      allowPermanent: true,
      threadId: undefined,
    });
    expect(toastSuccess).toHaveBeenCalledWith("已在 构建服务器 永久删除");
    expect(document.body.querySelector('[data-testid="file-permanent-delete-modal"]')).toBeNull();
  });

  it("4. Enforces local (incl. Windows+WSL) copy/paste loop vs cross-machine single-file copy & folder block", async () => {
    // 4a. Windows + local WSL node -> \\wsl.localhost\Ubuntu\... + paste flow
    const wslNode = makeNode({
      nodeId: "n-wsl",
      label: "WSL2",
      osKind: "wsl",
      wslDistro: "Ubuntu",
      isLocal: true,
      cwd: "/home/dev/repo",
    });
    mockStandardProjectApis(wslNode);
    const copyFile = vi.fn().mockResolvedValue(undefined);
    const showItemInFolder = vi.fn().mockResolvedValue(undefined);
    const openDirectoryPath = vi.fn().mockResolvedValue(undefined);
    const readClipboardFiles = vi.fn().mockResolvedValue(["C:\\Users\\me\\Desktop\\hello.txt"]);
    const stageTempFileCopy = vi.fn().mockResolvedValue({ tempPath: "/tmp/staged" });
    window.synDesktop = {
      platform: "win32",
      copyFile,
      showItemInFolder,
      openDirectoryPath,
      readClipboardFiles,
      stageTempFileCopy,
    } as unknown as typeof origDesktop;
    const mutateSpy = vi.spyOn(store, "mutateProjectFile").mockResolvedValue({
      ok: true,
      op: "paste",
      relPaths: ["hello.txt"],
    });

    await renderEl(h(FileDrawer, { node: wslNode, thread: wslNode.snapshot!.threads[0] }));
    await vi.waitFor(() => expect(host.querySelector('[data-project-file="README.md"]')).toBeTruthy());

    await contextMenuOn(host.querySelector('[data-project-file="README.md"]'));
    await clickEl(menuItemButton("copy-item"));
    expect(copyFile).toHaveBeenCalledWith("\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo\\README.md");

    await contextMenuOn(host.querySelector('[data-project-file="README.md"]'));
    await clickEl(menuItemButton("reveal"));
    expect(showItemInFolder).toHaveBeenCalledWith("\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo\\README.md");

    await contextMenuOn(host.querySelector('[data-testid="file-drawer-list-pane"]'));
    await clickEl(menuItemButton("paste"));
    expect(readClipboardFiles).toHaveBeenCalledTimes(1);
    expect(mutateSpy).toHaveBeenCalledWith("n-wsl", "p1", {
      op: "paste",
      sourceAbsPaths: ["C:\\Users\\me\\Desktop\\hello.txt"],
      targetDirRelPath: "",
      threadId: undefined,
    });

    // 4b. Cross-machine remote node -> single-file copy/open uses stageTempFileCopy with 副本 label; folder copy is strictly blocked
    const remoteMac = makeNode({
      nodeId: "n-remote-mac",
      label: "远端MacStudio",
      osKind: "mac",
      isLocal: false,
      cwd: "/Users/studio/repo",
    });
    mockStandardProjectApis(remoteMac);
    copyFile.mockClear();
    stageTempFileCopy.mockClear();
    const rawSpy = vi.spyOn(store, "loadFileRawBlob").mockResolvedValue(new Blob(["remote-bytes"], { type: "text/plain" }));
    const toastSuccess = vi.spyOn(toast, "success");
    const toastError = vi.spyOn(toast, "error");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    await renderEl(h(FileDrawer, { node: remoteMac, thread: remoteMac.snapshot!.threads[0] }));
    await vi.waitFor(() => expect(host.querySelector('[data-project-file="README.md"]')).toBeTruthy());

    // Menu shows 副本 badge on open-system & copy-item
    await contextMenuOn(host.querySelector('[data-project-file="README.md"]'));
    expect(menuItemButton("open-system")?.textContent).toContain("副本");
    expect(menuItemButton("copy-item")?.textContent).toContain("副本");
    await clickEl(menuItemButton("copy-item"));
    await vi.waitFor(() => expect(stageTempFileCopy).toHaveBeenCalledTimes(1));
    expect(rawSpy).toHaveBeenCalledWith("n-remote-mac", "p1", "README.md", undefined, undefined);
    expect(stageTempFileCopy).toHaveBeenCalledWith({
      suggestedName: "README.md",
      bytes: expect.any(Uint8Array),
      sourceLabel: "远端MacStudio",
      copyToClipboard: true,
    });
    expect(toastSuccess).toHaveBeenCalledWith("已复制文件副本到本机剪贴板（来自 远端MacStudio）");

    // 旧预期：右键远端 README.md 点 open-system 直接调 stageTempFileCopy
    // 新预期：按 B-P0-2 拍板，远端 open-system 严格遵守 SYSTEM_OPEN_SAFE_EXTENSIONS 白名单；
    //   README.md（非白名单）不得调用 stageTempFileCopy；白名单安全文件（report.pdf）正常调用。
    // 依据：Wave 1 B-P0-2
    await contextMenuOn(host.querySelector('[data-project-file="README.md"]'));
    await clickEl(menuItemButton("open-system"));
    expect(stageTempFileCopy).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => expect(host.querySelector('[data-project-file="report.pdf"]')).toBeTruthy());
    await contextMenuOn(host.querySelector('[data-project-file="report.pdf"]'));
    await clickEl(menuItemButton("open-system"));
    await vi.waitFor(() => expect(stageTempFileCopy).toHaveBeenCalledTimes(2));
    expect(stageTempFileCopy).toHaveBeenLastCalledWith({
      suggestedName: "report.pdf",
      bytes: expect.any(Uint8Array),
      sourceLabel: "远端MacStudio",
      openWithSystem: true,
    });
    expect(toastSuccess).toHaveBeenCalledWith("已用本机应用打开副本（来自 远端MacStudio）");

    // Copy remote path
    await contextMenuOn(host.querySelector('[data-project-file="README.md"]'));
    await clickEl(menuItemButton("copy-path"));
    expect(writeText).toHaveBeenCalledWith("/Users/studio/repo/README.md");
    expect(toastSuccess).toHaveBeenCalledWith("已复制来源路径（远端MacStudio）");

    // Hard block: remote folder copy NEVER pulls folder into clipboard
    stageTempFileCopy.mockClear();
    copyFile.mockClear();
    await contextMenuOn(host.querySelector('[data-project-file="src"]'));
    await clickEl(menuItemButton("copy-item"));
    expect(copyFile).not.toHaveBeenCalled();
    expect(stageTempFileCopy).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith("跨机不支持直接复制整个文件夹到剪贴板，请仅复制单个文件或保存到本机");
  });

  it("5. Workspace expand fills App shell, toggles/Esc restores width, and preserves selection, dirs, search, scrollTop & chat draft", async () => {
    const macNode = makeNode({ nodeId: "n-mac", label: "Mac主机", osKind: "mac", isLocal: true, cwd: "/Users/dev/repo" });
    mockStandardProjectApis(macNode);
    localStorage.setItem("syn-ui:active-view", JSON.stringify("chat"));
    localStorage.setItem("syn-ui:right-mode", JSON.stringify("files"));
    localStorage.setItem("syn-right-panel", "true");
    localStorage.setItem("syn-work-panel-width", "340");

    store.useWorkbench.setState({
      nodes: { "n-mac": macNode },
      selected: { nodeId: "n-mac", threadId: "t1" },
      draftsByThread: { "n-mac:t1": "未发送的草稿内容" },
      items: [],
      loading: false,
    });
    window.synDesktop = { platform: "darwin" } as unknown as typeof origDesktop;

    await renderEl(h(App));
    await vi.waitFor(() => expect(host.querySelector('[data-testid="file-drawer-expand-toggle"]')).toBeTruthy());

    // Confirm initial dock width & chat draft textarea
    const dock = () => host.querySelector<HTMLElement>('[data-testid="chat-right-dock"]')!;
    const chatShellWrapper = () => host.querySelector<HTMLElement>('[data-testid="chat-shell"]')!.parentElement!;
    expect(dock().style.width).toBe("340px");
    const composer = host.querySelector<HTMLTextAreaElement>('[data-chat-composer] textarea')!;
    expect(composer.value).toBe("未发送的草稿内容");
    await fillTextarea(composer, "继续编辑中的草稿内容");

    // Expand directory, search "App", select src/App.tsx, and scroll preview
    await clickEl(host.querySelector('[data-project-file="src"]'));
    await vi.waitFor(() => expect(host.querySelector('[data-project-file="src/App.tsx"]')).toBeTruthy());

    vi.useFakeTimers();
    const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="项目相对路径"]')!;
    await fillInput(searchInput, "App");
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    vi.useRealTimers();
    await vi.waitFor(() => expect(host.querySelector('[data-search-file="src/App.tsx"]')).toBeTruthy());

    await clickEl(host.querySelector('[data-project-file="src/App.tsx"]'));
    await vi.waitFor(() => expect(host.querySelector('[data-testid="file-source-lines"]')).toBeTruthy());

    const previewScroll = host.querySelector<HTMLDivElement>('[data-testid="file-preview-scroll"]')!;
    previewScroll.scrollTop = 240;
    await act(async () => {
      previewScroll.dispatchEvent(new Event("scroll"));
    });

    // Click 放大
    const expandBtn = () => host.querySelector<HTMLButtonElement>('[data-testid="file-drawer-expand-toggle"]')!;
    expect(expandBtn().textContent).toContain("放大");
    await clickEl(expandBtn());

    expect(expandBtn().textContent).toContain("还原");
    expect(host.querySelector('[data-testid="file-drawer-root"]')?.getAttribute("data-expanded")).toBe("true");
    expect(dock().style.width).toBe("");
    expect(dock().className).toContain("flex-1");
    expect(chatShellWrapper().hidden).toBe(true);
    // Side-by-side: both list pane and preview pane are visible!
    expect(host.querySelector<HTMLElement>('[data-testid="file-drawer-list-pane"]')!.hidden).toBe(false);
    expect(host.querySelector<HTMLElement>('[data-testid="file-drawer-preview-pane"]')!.hidden).toBe(false);
    // All state preserved after expand
    expect(host.querySelector<HTMLInputElement>('input[aria-label="项目相对路径"]')!.value).toBe("App");
    expect(host.querySelector('[data-project-file="src/App.tsx"]')).toBeTruthy();
    expect(host.querySelector<HTMLDivElement>('[data-testid="file-preview-scroll"]')!.scrollTop).toBe(240);
    expect(host.querySelector<HTMLTextAreaElement>('[data-chat-composer] textarea')!.value).toBe("继续编辑中的草稿内容");

    // Esc does NOT restore when context menu is open (closes only context menu)
    await contextMenuOn(host.querySelector('[data-project-file="src/App.tsx"]'));
    expect(document.body.querySelector('[data-testid="file-context-menu"]')).toBeTruthy();
    await pressKey(window, "Escape");
    expect(document.body.querySelector('[data-testid="file-context-menu"]')).toBeNull();
    expect(host.querySelector('[data-testid="file-drawer-root"]')?.getAttribute("data-expanded")).toBe("true");

    // Esc does NOT restore when inline rename input is open (closes only inline input)
    await contextMenuOn(host.querySelector('[data-project-file="src/App.tsx"]'));
    await clickEl(menuItemButton("rename"));
    const renameInput = host.querySelector<HTMLInputElement>('[data-testid="file-inline-rename-input"]')!;
    expect(renameInput).toBeTruthy();
    await pressKey(renameInput, "Escape");
    expect(host.querySelector('[data-testid="file-inline-rename-input"]')).toBeNull();
    expect(host.querySelector('[data-testid="file-drawer-root"]')?.getAttribute("data-expanded")).toBe("true");

    // Esc restores workspace when no overlay is open
    await pressKey(window, "Escape");
    expect(host.querySelector('[data-testid="file-drawer-root"]')?.getAttribute("data-expanded")).toBe("false");
    expect(dock().style.width).toBe("340px");
    expect(chatShellWrapper().hidden).toBe(false);
    expect(host.querySelector<HTMLInputElement>('input[aria-label="项目相对路径"]')!.value).toBe("App");
    expect(host.querySelector('[data-project-file="src/App.tsx"]')).toBeTruthy();
    expect(host.querySelector<HTMLDivElement>('[data-testid="file-preview-scroll"]')!.scrollTop).toBe(240);
    expect(host.querySelector<HTMLTextAreaElement>('[data-chat-composer] textarea')!.value).toBe("继续编辑中的草稿内容");

    // Toggle back on then restore via clicking 还原 button
    await clickEl(expandBtn());
    expect(host.querySelector('[data-testid="file-drawer-root"]')?.getAttribute("data-expanded")).toBe("true");
    await clickEl(expandBtn());
    expect(host.querySelector('[data-testid="file-drawer-root"]')?.getAttribute("data-expanded")).toBe("false");
    expect(dock().style.width).toBe("340px");
  });
});
