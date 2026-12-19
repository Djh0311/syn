// @vitest-environment happy-dom
import { realpathSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { App } from "../src/renderer/App";
import { FileDrawer, isSameOsLocalNode } from "../src/renderer/widgets/FileDrawer";
import * as store from "../src/renderer/store/workbenchStore";
import { KernelSnapshot } from "../src/shared/protocol";
import { RemoteHttpError } from "../src/shared/remoteClient";
import { MAX_RAW_PREVIEW_BYTES } from "../src/shared/fileLinkProtocol";
import { ensureTestStorage } from "./testStorage";

const ipc = vi.hoisted(() => ({
  claim: vi.fn(),
  handle: vi.fn(),
  open: vi.fn().mockResolvedValue(""),
  show: vi.fn(),
  trusted: vi.fn(),
  rendererOn: new Map<string, Set<(...args: unknown[]) => void>>(),
  exposedApi: {} as Record<string, unknown>,
  openFileInMainImpl: null as null | ((...args: unknown[]) => unknown),
}));
vi.mock("electron", () => ({
  app: { on: vi.fn(), setAsDefaultProtocolClient: ipc.claim, whenReady: () => new Promise(() => {}) },
  ipcMain: { handle: ipc.handle, on: vi.fn() },
  shell: { openPath: ipc.open, showItemInFolder: ipc.show },
  contextBridge: {
    exposeInMainWorld: (key: string, val: unknown) => {
      ipc.exposedApi[key] = val;
    },
  },
  ipcRenderer: {
    on: (channel: string, fn: (...args: unknown[]) => void) => {
      const set = ipc.rendererOn.get(channel) ?? new Set();
      set.add(fn);
      ipc.rendererOn.set(channel, set);
    },
    removeListener: (channel: string, fn: (...args: unknown[]) => void) => {
      ipc.rendererOn.get(channel)?.delete(fn);
    },
    send: vi.fn(),
    invoke: (channel: string, ...args: unknown[]) => {
      const handler = ipc.handle.mock.calls.findLast(([ch]) => ch === channel)?.[1];
      if (!handler) throw new Error(`No ipcMain handler for ${channel}`);
      return handler({ sender: { id: 42 } }, ...args);
    },
  },
  webUtils: { getPathForFile: vi.fn(() => "") },
}));
vi.mock("../src/main/spotlightWindow", async () => {
  const actual = await vi.importActual<typeof import("../src/main/spotlightWindow")>("../src/main/spotlightWindow");
  return {
    ...actual,
    TrustedWindows: class { assert = ipc.trusted; },
    createSpotlight: vi.fn(),
    shortcutController: vi.fn(),
    openFileInMain: (...args: unknown[]) =>
      ipc.openFileInMainImpl ? ipc.openFileInMainImpl(...args) : actual.openFileInMain(...(args as Parameters<typeof actual.openFileInMain>)),
  };
});
vi.mock("../src/main/services", () => ({createServices:vi.fn()}));
vi.mock("../src/shared/blackbox", () => ({createBlackboxLogger:() => ({write:vi.fn()}), installCrashHandlers:vi.fn(), mirrorProcessOutput:vi.fn()}));

it("A-10 checks canonical reveal targets and validates system-open file types", async () => {
  const {validateOpenFilePath,validateShowItemInFolderPath} = await import("../src/main/main");
  const open = ipc.handle.mock.calls.find(([channel]) => channel === "syn:open-file")![1];
  const show = ipc.handle.mock.calls.find(([channel]) => channel === "syn:show-item-in-folder")![1];
  const dir = mkdtempSync(join(process.cwd(), ".ipc-fixture-"));
  const event = {};
  try {
    for (const ext of ["js","sh","bat","cmd","ps1","exe","command","app","lnk","url","py"]) {
      const file = join(dir, "test."+ext);
      writeFileSync(file,"");
      await expect(open(event,file)).rejects.toThrow();
      expect(validateShowItemInFolderPath(file)).toBe(file);
    }
    for (const path of [dir,"\\\\server\\share\\a.mp4","//server/share/a.mp4","relative.mp4",join(dir,"missing.pdf")]) {
      expect(() => validateShowItemInFolderPath(path)).toThrow();
      await expect(open(event,path)).rejects.toThrow();
    }
    expect(ipc.open).not.toHaveBeenCalled();
    for (const ext of ["mp4","mov","webm","m4v","png","jpg","jpeg","gif","webp","pdf"]) {
      const file = join(dir, "test."+ext);
      writeFileSync(file,"");
      expect(validateOpenFilePath(file)).toBe(file);
      await open(event,file);
      expect(ipc.open).toHaveBeenLastCalledWith(file);
    }
    const pdf = join(dir, "test.pdf");
    const canonical = vi.spyOn(realpathSync, "native").mockReturnValueOnce("//fixture/share/test.pdf");
    try { expect(() => show(event,pdf)).toThrow(); expect(ipc.show).not.toHaveBeenCalled(); }
    finally { canonical.mockRestore(); }
    show(event,pdf);
    expect(ipc.show).toHaveBeenCalledExactlyOnceWith(pdf);
    ipc.trusted.mockImplementation(() => {throw Error("untrusted");});
    await expect(open({},pdf)).rejects.toThrow("untrusted");
    expect(() => show({},pdf)).toThrow("untrusted");
    expect(ipc.open).toHaveBeenCalledTimes(10);
    expect(ipc.show).toHaveBeenCalledTimes(1);
  } finally {rmSync(dir,{force:true,recursive:true});}
});

it.each([
  [true, "linux", "wsl", MAX_RAW_PREVIEW_BYTES, true],
  [false, "linux", "linux", MAX_RAW_PREVIEW_BYTES + 1, false],
  [true, "win32", "wsl", MAX_RAW_PREVIEW_BYTES + 1, false],
  [true, "win32", "win", MAX_RAW_PREVIEW_BYTES + 1, true],
  [true, "darwin", "mac", 512, true],
] as const)("drawer local=%s platform=%s kernel=%s bytes=%i", async (isLocal,platform,osKind,sizeBytes,localButtons) => {
  const node = {config:{nodeId:"n",baseUrl:"https://node.test",isLocal}, status:"online",
    snapshot:{machine:{osKind},projects:[],touchedFilesByThread:{}}} as unknown as store.NodeView;
  expect(isSameOsLocalNode(node,platform)).toBe(localButtons);
  const initial = store.useWorkbench.getState();
  const desktop = window.synDesktop;
  const absPath = "/project/v.mp4";
  const actions = {platform,showItemInFolder:vi.fn().mockResolvedValue(undefined),openFilePath:vi.fn().mockResolvedValue(undefined)};
  window.synDesktop = actions as unknown as typeof desktop;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const preview = vi.spyOn(store,"loadFilePreview").mockResolvedValue({relPath:"v.mp4",absPath,kind:"video",mimeType:"video/mp4",sizeBytes,truncated:false,mediaStreamUrl:"/api/media?t=fixture"});
  vi.spyOn(store,"loadProjectFiles").mockResolvedValue({entries:[]} as never);
  const raw = vi.spyOn(store,"loadFileRawBlobUrl").mockResolvedValue("blob:fixture");
  try {
    store.useWorkbench.setState({nodes:{n:node},pendingFilePreview:{seq:1,nodeId:"n",projectId:"p",threadId:"t",relPath:"v.mp4"}});
    await act(async () => root.render(h(FileDrawer,{node,previewProjectId:"p"})));
    expect(preview).toHaveBeenCalledWith("n","p","v.mp4",expect.anything(),"t");
    const large = sizeBytes > MAX_RAW_PREVIEW_BYTES;
    expect(raw).toHaveBeenCalledTimes(large ? 0 : 1);
    expect(host.querySelector("video[controls]")?.getAttribute("src")).toBe(large ? "https://node.test/api/media?t=fixture" : "blob:fixture");
    for (const [label, action] of [["在文件夹中打开",actions.showItemInFolder],["用系统应用打开",actions.openFilePath]] as const) {
      const button = [...host.querySelectorAll("button")].find(b=>b.textContent===label);
      expect(!!button).toBe(localButtons);
      if (button) {button.click(); expect(action).toHaveBeenCalledWith(absPath);}
    }
    if (localButtons) {
      preview.mockResolvedValue({relPath:"run.js",absPath:"/project/run.js",kind:"text",mimeType:"text/javascript",sizeBytes:24,truncated:false});
      await act(async () => store.openFilePreview({nodeId:"n",projectId:"p",threadId:"t",relPath:"run.js"}));
      expect(host.textContent).toContain("在文件夹中打开");
      expect(host.textContent).not.toContain("用系统应用打开");
    }
  } finally {
    act(() => root.unmount());
    store.useWorkbench.setState(initial,true);
    window.synDesktop = desktop;
    vi.restoreAllMocks(); vi.unstubAllGlobals();
  }
});

it("A-18 restores playback on renewal, limits consecutive errors and aborts renewal on close", async () => {
  const initial = store.useWorkbench.getState();
  const node = {config:{nodeId:"n",baseUrl:"https://node.test",isLocal:false},status:"online",
    snapshot:{projects:[],touchedFilesByThread:{}}} as unknown as store.NodeView;
  const target = {nodeId:"n",projectId:"p",threadId:"t",relPath:"v.mp4"};
  const media = (ticket: number) => ({relPath:target.relPath,kind:"video" as const,mimeType:"video/mp4",
    sizeBytes:MAX_RAW_PREVIEW_BYTES+1,truncated:false,mediaStreamUrl:"/media?t="+ticket});
  let ticket = 0;
  const preview = vi.spyOn(store,"loadFilePreview").mockImplementation(async () => media(++ticket));
  const raw = vi.spyOn(store,"loadFileRawBlobUrl");
  vi.spyOn(store,"loadProjectFiles").mockResolvedValue({entries:[],dir:""});
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host = document.createElement("div"), root = createRoot(host);
  const fire = (video: HTMLVideoElement,type: string) => act(async () => { video.dispatchEvent(new Event(type)); });
  try {
    store.useWorkbench.setState({nodes:{n:node},pendingFilePreview:{...target,seq:1}});
    await act(async () => root.render(h(FileDrawer,{node,previewProjectId:"p"})));
    const video = host.querySelector("video")!;
    expect(video.src).toBe("https://node.test/media?t=1");
    video.currentTime = 642;
    vi.spyOn(video,"paused","get").mockReturnValue(false);
    const play = vi.spyOn(video,"play").mockResolvedValue();
    await fire(video,"error");
    expect(video.src).toBe("https://node.test/media?t=2");
    video.currentTime = 0;
    await fire(video,"loadedmetadata");
    expect(video.currentTime).toBe(642);
    expect(play).toHaveBeenCalledOnce();
    await fire(video,"error");
    await fire(video,"error");
    expect(preview).toHaveBeenCalledTimes(3);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("视频播放地址已失效，请重新打开");
    await fire(video,"playing");
    let finish!: (value: ReturnType<typeof media>) => void;
    preview.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await fire(video,"error");
    const signal = preview.mock.calls.at(-1)![3]!;
    expect(signal.aborted).toBe(false);
    await act(async () => root.render(null));
    expect(signal.aborted).toBe(true);
    await act(async () => finish(media(4)));
    expect(raw).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    store.useWorkbench.setState(initial,true);
    vi.restoreAllMocks(); vi.unstubAllGlobals();
  }
});

it.each([true,false])("only regular startup registers the system link handler (smoke=%s)",async smoke=>{
  vi.resetModules();
  ipc.claim.mockClear();
  vi.stubEnv("SYN_SMOKE_STUB_SIDE_EFFECTS",smoke?"1":undefined);
  try {
    await import("../src/main/main");
    if (smoke) expect(ipc.claim).not.toHaveBeenCalled();
    else expect(ipc.claim).toHaveBeenCalledExactlyOnceWith("syn");
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["discarded","removed","broken"])("交接后已打开的文件与消息链接固定原来源，%s 后仍可另选项目文件", async (status) => {
  const initial = store.useWorkbench.getState();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host = document.createElement("div"), root = createRoot(host);
  const tree = vi.spyOn(store,"loadProjectFiles").mockResolvedValue({entries:[{name:"a.md",relPath:"a.md",isDir:false}]} as never);
  const preview = vi.spyOn(store,"loadFilePreview").mockRejectedValue(new RemoteHttpError(409,"原工作副本已丢弃"));
  preview.mockResolvedValueOnce({relPath:"a.md",kind:"text",contentText:"copy"} as never);
  const thread = {projectId:"p",threadId:"old",worktree:{path:"/wt",branch:"syn/wt-old",status:"handed_off",handedOffTo:"child"}};
  const render = async (status: string) => {
    const next = {...thread,threadId:"child",worktree:{...thread.worktree,status}};
    const threads = status === "removed"
      ? [{...thread,worktree:{...thread.worktree,handedOffTo:undefined,discardedAt:new Date().toISOString()}}]
      : status === "broken" ? [thread] : [thread,next];
    const node = {config:{nodeId:"n"},status:"online",snapshot:{machine:{},projects:[],threads,touchedFilesByThread:{}}} as unknown as store.NodeView;
    await act(async () => {
      store.useWorkbench.setState({nodes:{n:node},pendingFilePreview:undefined});
      root.render(h(FileDrawer,{node,thread:node.snapshot!.threads[0]}));
    });
  };
  try {
    await render("active");
    expect(tree).toHaveBeenLastCalledWith("n","p","",expect.anything(),"old");
    const openRow = () => act(async () => host.querySelector<HTMLButtonElement>('[data-project-file="a.md"]')!.click());
    const back = () => act(async () => host.querySelector<HTMLButtonElement>('[title="返回文件列表"]')!.click());
    await openRow();
    expect(preview).toHaveBeenLastCalledWith("n","p","a.md",expect.anything(),"old");
    await render(status);
    expect(preview.mock.calls.map(call=>call[4])).toEqual(["old","old"]);
    expect(host.textContent).toContain("原工作副本已丢弃");
    await back();
    expect(tree).toHaveBeenLastCalledWith("n","p","",expect.anything(),undefined);
    await openRow();
    expect(preview).toHaveBeenLastCalledWith("n","p","a.md",expect.anything(),undefined);
    await back();
    await act(async () => {store.useWorkbench.setState({pendingFilePreview:{seq:4,nodeId:"n",threadId:"old",projectId:"p",relPath:"a.md"}});});
    expect(preview).toHaveBeenLastCalledWith("n","p","a.md",expect.anything(),"old");
    expect(host.textContent).toContain("原工作副本已丢弃");
    await act(async () => {host.querySelector<HTMLButtonElement>('[title="返回文件列表"]')!.click();});
    expect(tree).toHaveBeenLastCalledWith("n","p","",expect.anything(),undefined);
  } finally {
    await act(async () => root.unmount());
    store.useWorkbench.setState(initial,true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("Item #6: registers syn:spotlight-open-file IPC with trusted-window & payload validation", async () => {
  vi.resetModules();
  ipc.handle.mockClear();
  ipc.trusted.mockReset();
  await import("../src/main/main");
  const spotlightOpenFile = ipc.handle.mock.calls.find(([channel]) => channel === "syn:spotlight-open-file")?.[1];
  expect(spotlightOpenFile).toBeTypeOf("function");

  // Rejects invalid / traversal / empty payloads
  await expect(spotlightOpenFile({}, null)).rejects.toThrow();
  await expect(spotlightOpenFile({}, { nodeId: "", projectId: "p1", relPath: "docs/a.md" })).rejects.toThrow();
  await expect(spotlightOpenFile({}, { nodeId: "n1", projectId: "p1", relPath: "../secret.txt" })).rejects.toThrow();

  // Rejects untrusted caller
  ipc.trusted.mockImplementationOnce(() => { throw new Error("untrusted-spotlight"); });
  await expect(
    spotlightOpenFile({}, { nodeId: "n1", projectId: "p1", threadId: "t1", relPath: "docs/方案.md" }),
  ).rejects.toThrow("untrusted-spotlight");
});

it("Item #6: FileDrawer renders preview_forbidden for 403 FILE_OUTSIDE_SCOPE without misreporting expired credentials, while 401 still prompts reconnect", async () => {
  const initial = store.useWorkbench.getState();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const node = {
    config: { nodeId: "n-scope", baseUrl: "https://node.test", isLocal: false },
    status: "online",
    snapshot: { machine: { machineId: "m-scope", osKind: "linux" }, projects: [{ projectId: "p1", name: "sample-app", cwd: "/home/demo/sample-app" }], threads: [], touchedFilesByThread: {} },
  } as unknown as store.NodeView;
  vi.spyOn(store, "loadProjectFiles").mockResolvedValue({ entries: [], dir: "" });
  const err403 = new RemoteHttpError(403, "Outside project");
  err403.code = "FILE_OUTSIDE_SCOPE";
  const preview = vi.spyOn(store, "loadFilePreview").mockRejectedValueOnce(err403);
  try {
    store.useWorkbench.setState({
      nodes: { "n-scope": node },
      pendingFilePreview: { seq: 10, nodeId: "n-scope", projectId: "p1", relPath: "../outside.pdf" },
    });
    await act(async () => root.render(h(FileDrawer, { node, previewProjectId: "p1" })));
    expect(host.textContent).not.toContain("连接凭证已失效");
    expect(host.textContent).toMatch(/当前无权预览|无权预览|项目外/);

    // Real 401 auth failure still shows reconnect credential message
    preview.mockRejectedValueOnce(new RemoteHttpError(401, "Unauthorized"));
    await act(async () => {
      store.useWorkbench.setState({
        pendingFilePreview: { seq: 11, nodeId: "n-scope", projectId: "p1", relPath: "docs/方案.md" },
      });
    });
    expect(host.textContent).toContain("连接凭证已失效");
  } finally {
    await act(async () => root.unmount());
    store.useWorkbench.setState(initial, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("Astra R2 #14: chains real main syn:spotlight-open-file IPC -> openFileInMain -> preload bridge -> App subscribeSpotlightOpenFile -> FileDrawer body without hijacking main selection", async () => {
  ensureTestStorage();
  vi.resetModules();
  ipc.handle.mockClear();
  ipc.trusted.mockReset();
  ipc.rendererOn.clear();
  ipc.exposedApi = {};

  const initial = store.useWorkbench.getState();
  const origDesktop = window.synDesktop;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  // Import real main.ts (registers syn:spotlight-open-file), real spotlightWindow.openFileInMain, and real preload.ts!
  const actualSpotlight = await vi.importActual<typeof import("../src/main/spotlightWindow")>("../src/main/spotlightWindow");
  const webContentsSend = vi.fn((channel: string, payload: unknown) => {
    for (const listener of ipc.rendererOn.get(channel) ?? []) {
      listener({}, payload);
    }
  });
  const fakeMainWin = {
    isDestroyed: () => false,
    isMinimized: () => false,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    webContents: { isDestroyed: () => false, send: webContentsSend },
  };
  ipc.openFileInMainImpl = (_getMain: unknown, _open: unknown, target: unknown) =>
    actualSpotlight.openFileInMain(
      () => fakeMainWin as never,
      async () => {},
      target as import("../src/main/spotlightWindow").SpotlightOpenFileTarget,
    );

  await import("../src/main/main");
  await import("../src/main/preload");

  const exposedDesktop = ipc.exposedApi.synDesktop as typeof window.synDesktop;
  expect(exposedDesktop?.spotlightOpenFile).toBeTypeOf("function");
  expect(exposedDesktop?.onSpotlightOpenFile).toBeTypeOf("function");
  window.synDesktop = exposedDesktop;

  const now = new Date().toISOString();
  const snap = KernelSnapshot.parse({
    epoch: "e-ipc14",
    seq: 1,
    machine: { machineId: "m-ipc14", hostname: "demo-mac", displayName: "Demo Mac", osKind: "mac" },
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
      { projectId: "p-main-14", machineId: "m-ipc14", name: "主项目", cwd: "/Users/demo/ai workspace/main-app", createdAt: now, updatedAt: now },
      { projectId: "p-bot-14", machineId: "m-ipc14", name: "助理项目", cwd: "/Users/demo/ai workspace/bot-app", createdAt: now, updatedAt: now },
    ],
    threads: [
      {
        threadId: "t-main-14",
        projectId: "p-main-14",
        entryId: "claude",
        modelId: "claude-opus-4-6",
        title: "主窗口工作对话",
        status: "idle",
        archived: false,
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
      },
      {
        threadId: "t-bot-14",
        projectId: "p-bot-14",
        botId: "bot-14",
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
    bots: [],
    pendingApprovals: [],
    touchedFilesByThread: {},
  });

  const nodeView = {
    config: { nodeId: "n-ipc14", label: "Demo Mac", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
    status: "online",
    snapshot: snap,
  } as unknown as store.NodeView;

  const mainDraftKey = "n-ipc14:t-main-14";
  const mainDraftText = "主窗口正在编辑的草稿-IPC14-不可被切换";
  const uniqueBody = "REAL-MAIN-PRELOAD-IPC-CHAIN-BODY-14-OK";

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  try {
    store.useWorkbench.setState({
      nodes: { "n-ipc14": nodeView },
      selected: { nodeId: "n-ipc14", threadId: "t-main-14" },
      draftsByThread: { [mainDraftKey]: mainDraftText },
    });
    vi.spyOn(store, "bootstrap").mockResolvedValue(undefined as never);
    vi.spyOn(store, "loadProjectFiles").mockResolvedValue({ entries: [], dir: "" });
    vi.spyOn(store, "loadFilePreview").mockResolvedValue({
      relPath: "docs/跨窗正文.md",
      absPath: "/Users/demo/ai workspace/bot-app/docs/跨窗正文.md",
      kind: "markdown",
      mimeType: "text/markdown",
      sizeBytes: 64,
      truncated: false,
      contentText: `# 跨窗正文\n\n${uniqueBody}\n`,
    });
    const selectThreadSpy = vi.spyOn(store, "selectThread").mockResolvedValue(undefined as never);

    await act(async () => root.render(h(App)));

    // Trigger real preload spotlightOpenFile -> main.ts syn:spotlight-open-file -> openFileInMain -> webContents.send -> preload onSpotlightOpenFile -> App subscribeSpotlightOpenFile -> FileDrawer!
    await act(async () => {
      await window.synDesktop!.spotlightOpenFile!({
        nodeId: "n-ipc14",
        projectId: "p-bot-14",
        threadId: "t-bot-14",
        relPath: "docs/跨窗正文.md",
      });
    });

    expect(ipc.trusted).toHaveBeenCalled();
    expect(fakeMainWin.show).toHaveBeenCalled();
    expect(fakeMainWin.focus).toHaveBeenCalled();
    expect(webContentsSend).toHaveBeenCalledWith(
      "syn:spotlight-open-file",
      expect.objectContaining({ nodeId: "n-ipc14", projectId: "p-bot-14", relPath: "docs/跨窗正文.md" }),
    );

    await vi.waitFor(() => {
      const drawer = host.querySelector('[data-testid="file-drawer-root"]');
      expect(drawer?.textContent).toContain(uniqueBody);
    }, { timeout: 5000 });

    // Main window focus & draft remain 100% unchanged!
    expect(selectThreadSpy).not.toHaveBeenCalledWith("n-ipc14", "t-bot-14");
    expect(store.useWorkbench.getState().selected).toEqual({ nodeId: "n-ipc14", threadId: "t-main-14" });
    expect(store.useWorkbench.getState().draftsByThread[mainDraftKey]).toBe(mainDraftText);
  } finally {
    ipc.openFileInMainImpl = null;
    await act(async () => root.unmount());
    host.remove();
    store.useWorkbench.setState(initial, true);
    window.synDesktop = origDesktop;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
