// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ChatComposer } from "../src/renderer/widgets/ChatCore/ChatComposer";
import { ChatTranscript } from "../src/renderer/widgets/ChatCore/ChatTranscript";
import { AttachmentNoticeBar } from "../src/renderer/widgets/ChatCore/AttachmentNoticeBar";
import { clearDraftAttachments, getDraftAttachments, useImageDraft, writeDraftEntries } from "../src/renderer/widgets/ChatCore/ContextBadge";
import {
  formatPathToken,
  insertPathsIntoText,
  isSameHostNode,
  normalizePathForTargetOs,
  partitionLocalPathFiles,
} from "../src/renderer/store/localFilePaths";
import * as workbenchStore from "../src/renderer/store/workbenchStore";
import { useWorkbench } from "../src/renderer/store/workbenchStore";

let roots: Root[] = [];
function mount(ui: React.ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => {
    root.render(ui);
  });
  return host;
}

afterEach(() => {
  for (const r of roots) {
    act(() => r.unmount());
  }
  roots = [];
  document.body.innerHTML = "";
  clearDraftAttachments();
  delete (window as { synDesktop?: unknown }).synDesktop;
});

describe("v0.3.4 local file path conversion & dismissible attachment notice", () => {
  it("normalizes Windows drive and verified WSL UNC paths only, rejecting unknown/mismatched distros and bare Linux Windows paths", () => {
    expect(normalizePathForTargetOs("F:\\workspace\\demo\\big video.mp4", "wsl", "Ubuntu-24.04")).toBe("/mnt/f/workspace/demo/big video.mp4");
    expect(normalizePathForTargetOs("\\\\wsl.localhost\\Ubuntu-24.04\\home\\user\\demo.zip", "wsl", "Ubuntu-24.04")).toBe("/home/user/demo.zip");
    // Unverified or mismatched WSL distro MUST refuse conversion (returns "" -> upload fallback)
    expect(normalizePathForTargetOs("\\\\wsl.localhost\\Ubuntu-24.04\\home\\user\\demo.zip", "wsl")).toBe("");
    expect(normalizePathForTargetOs("\\\\wsl.localhost\\Debian\\home\\user\\demo.zip", "wsl", "Ubuntu-24.04")).toBe("");
    // Bare Linux host does not share Windows drive letters
    expect(normalizePathForTargetOs("F:\\workspace\\demo.zip", "linux")).toBe("");
    expect(normalizePathForTargetOs("/Users/demo/archive.tar.gz", "mac")).toBe("/Users/demo/archive.tar.gz");
    expect(formatPathToken("/mnt/f/demo/file.mp4")).toBe("/mnt/f/demo/file.mp4");
    expect(formatPathToken("/mnt/f/my folder/big file.mp4")).toBe('"/mnt/f/my folder/big file.mp4"');

    const inserted = insertPathsIntoText("帮我看下", ["/mnt/f/my folder/big file.mp4"], 4);
    expect(inserted.text).toBe('帮我看下 "/mnt/f/my folder/big file.mp4"');
  });

  it("converts local same-host files of any size (>10 MiB included) to paths while forcing upload for unknown/remote/loopback-forwarded nodes", () => {
    const bigFile = new File(["x"], "huge-video.mp4", { type: "video/mp4" });
    Object.defineProperty(bigFile, "size", { value: 64 * 1024 * 1024 });
    const otherDistroFile = new File(["y"], "other-distro.tar", { type: "application/x-tar" });
    const pastedImg = new File(["img"], "paste.png", { type: "image/png" });

    (window as { synDesktop?: unknown }).synDesktop = {
      platform: "win32",
      getPathForFile: (f: File) =>
        f === bigFile
          ? "F:\\media\\huge-video.mp4"
          : f === otherDistroFile
            ? "\\\\wsl.localhost\\OtherDistro\\tmp\\other-distro.tar"
            : "",
    };

    // Unknown node MUST never be assumed local
    expect(isSameHostNode(undefined, "win32")).toBe(false);
    expect(partitionLocalPathFiles([bigFile], undefined, "win32").uploadFiles).toEqual([bigFile]);

    // Remote node connected via loopback SSH port-forward (isLocal: false) MUST upload
    const forwardedRemote = {
      config: { baseUrl: "http://127.0.0.1:28940", isLocal: false },
      snapshot: { machine: { osKind: "linux" } },
    };
    expect(isSameHostNode(forwardedRemote, "win32")).toBe(false);
    expect(partitionLocalPathFiles([bigFile], forwardedRemote, "win32")).toEqual({ localPaths: [], uploadFiles: [bigFile] });

    const localWslNode = {
      config: { baseUrl: "http://127.0.0.1:18940", isLocal: true },
      snapshot: { machine: { osKind: "wsl", wslDistro: "Ubuntu-24.04" } },
    };
    expect(isSameHostNode(localWslNode, "win32")).toBe(true);
    const localSplit = partitionLocalPathFiles([bigFile, otherDistroFile, pastedImg], localWslNode, "win32");
    expect(localSplit.localPaths).toEqual(["/mnt/f/media/huge-video.mp4"]);
    expect(localSplit.uploadFiles).toEqual([otherDistroFile, pastedImg]);

    const remoteMacNode = {
      config: { baseUrl: "http://100.64.0.9:18940", isLocal: false },
      snapshot: { machine: { osKind: "mac" } },
    };
    expect(isSameHostNode(remoteMacNode, "win32")).toBe(false);
    const remoteSplit = partitionLocalPathFiles([bigFile, pastedImg], remoteMacNode, "win32");
    expect(remoteSplit.localPaths).toEqual([]);
    expect(remoteSplit.uploadFiles).toEqual([bigFile, pastedImg]);
  });

  it("inserts local file path directly into ChatComposer without triggering upload or 10 MiB error", async () => {
    const bigFile = new File(["x"], "recording 01.mp4", { type: "video/mp4" });
    Object.defineProperty(bigFile, "size", { value: 120 * 1024 * 1024 });
    (window as { synDesktop?: unknown }).synDesktop = {
      platform: "win32",
      getPathForFile: () => "D:\\captures\\recording 01.mp4",
    };

    useWorkbench.setState({
      nodes: {
        "local-wsl": {
          config: { nodeId: "local-wsl", label: "WSL", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
          status: "online",
          snapshot: { machine: { machineId: "m1", label: "WSL", osKind: "wsl" } } as never,
        },
      },
      selected: { nodeId: "local-wsl", threadId: "t-1" },
    });

    const onImagesSpy = vi.fn();
    function Harness() {
      const [text, setText] = useState("分析这个文件");
      const imageDraft = useImageDraft("local-wsl:t-1");
      return (
        <ChatComposer
          draftKey="local-wsl:t-1"
          value={text}
          onChange={setText}
          canSend={Boolean(text.trim())}
          onSend={() => setText("")}
          onImages={(files) => {
            onImagesSpy(files);
            imageDraft.add(files);
          }}
          above={<AttachmentNoticeBar notice={imageDraft.notice} onDismiss={imageDraft.clearNotice} />}
        />
      );
    }

    const host = mount(<Harness />);
    const input = host.querySelector<HTMLInputElement>('[data-testid="composer-file-input"]')!;
    await act(async () => {
      Object.defineProperty(input, "files", { value: [bigFile], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const textarea = host.querySelector("textarea")!;
    expect(textarea.value).toBe('分析这个文件 "/mnt/d/captures/recording 01.mp4"');
    expect(onImagesSpy).not.toHaveBeenCalled();
    expect(host.querySelector("[data-attachment-notice]")).toBeNull();
  });

  it("allows closing oversized attachment notice via button and auto-clears notice on next text-only send", async () => {
    const oversized = new File(["x"], "too-large.bin", { type: "application/octet-stream" });
    Object.defineProperty(oversized, "size", { value: 15 * 1024 * 1024 });

    const sent: string[] = [];
    function Harness() {
      const [text, setText] = useState("普通文字消息");
      const imageDraft = useImageDraft("remote:t-2");
      return (
        <ChatComposer
          draftKey="remote:t-2"
          value={text}
          onChange={setText}
          canSend={Boolean(text.trim())}
          onSend={() => {
            sent.push(text);
            setText("");
          }}
          onImages={imageDraft.add}
          above={<AttachmentNoticeBar notice={imageDraft.notice} onDismiss={imageDraft.clearNotice} />}
        />
      );
    }

    const host = mount(<Harness />);
    const input = host.querySelector<HTMLInputElement>('[data-testid="composer-file-input"]')!;

    // Trigger 10 MiB warning (no local path -> upload fallback)
    await act(async () => {
      Object.defineProperty(input, "files", { value: [oversized], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.querySelector("[data-attachment-notice]")?.textContent).toContain("10 MiB");

    // 1. Clicking close button dismisses it immediately
    const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="关闭附件提示"]')!;
    expect(closeBtn).toBeTruthy();
    await act(async () => {
      closeBtn.click();
    });
    expect(host.querySelector("[data-attachment-notice]")).toBeNull();

    // 2. Trigger again, then send a normal text-only message -> auto-clears notice!
    await act(async () => {
      Object.defineProperty(input, "files", { value: [oversized], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.querySelector("[data-attachment-notice]")?.textContent).toContain("10 MiB");

    const sendBtn = host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    await act(async () => {
      sendBtn.click();
    });
    expect(sent).toEqual(["普通文字消息"]);
    expect(host.querySelector("[data-attachment-notice]")).toBeNull();
  });

  it("Item #6: renders pasted/dropped local paths inside user message bubbles as clickable file openers and inline image previews", async () => {
    const initial = useWorkbench.getState();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const nodeView = {
      config: { nodeId: "node-demo-mac", label: "Demo Mac", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: true },
      status: "online",
      snapshot: {
        machine: { machineId: "machine-demo-mac", displayName: "Demo Mac", hostname: "demo-mac", osKind: "mac" },
        projects: [{ projectId: "proj-sample", name: "sample-app", cwd: "/Users/demo/ai workspace/sample-app" }],
        threads: [{ threadId: "thread-user-paths", projectId: "proj-sample", title: "Demo" }],
        touchedFilesByThread: {},
      },
    } as unknown as workbenchStore.NodeView;
    useWorkbench.setState({ nodes: { "node-demo-mac": nodeView } });

    const resolveSpy = vi.spyOn(workbenchStore, "resolveProjectFiles").mockResolvedValue({
      results: [
        {
          candidate: "docs/方案.md",
          status: "resolved",
          matches: [{ relPath: "docs/方案.md", absPath: "/Users/demo/ai workspace/sample-app/docs/方案.md" }],
        },
        {
          candidate: "/Users/demo/ai workspace/sample-app/报告 初稿.pdf",
          status: "resolved",
          matches: [{ relPath: "报告 初稿.pdf", absPath: "/Users/demo/ai workspace/sample-app/报告 初稿.pdf" }],
        },
        {
          candidate: "output/今天 第一版.png",
          status: "resolved",
          matches: [{ relPath: "output/今天 第一版.png", absPath: "/Users/demo/ai workspace/sample-app/output/今天 第一版.png" }],
        },
      ],
    });
    const blobSpy = vi.spyOn(workbenchStore, "loadFileRawBlobUrl").mockResolvedValue("blob:https://demo.local/user-pasted-img");

    try {
      const userItem = {
        type: "user" as const,
        itemId: "user-pasted-1",
        threadId: "thread-user-paths",
        createdAt: new Date().toISOString(),
        text: '帮我看下 docs/方案.md 和 output/今天 第一版.png 以及 "/Users/demo/ai workspace/sample-app/报告 初稿.pdf"',
        userTextAuthoritative: true,
      };
      const host = mount(
        <ChatTranscript
          items={[userItem]}
          nodeId="node-demo-mac"
          projectId="proj-sample"
          threadId="thread-user-paths"
          online
        />,
      );

      await vi.waitFor(() => {
        expect(resolveSpy).toHaveBeenCalledWith(
          "node-demo-mac",
          "proj-sample",
          expect.objectContaining({
            threadId: "thread-user-paths",
            candidates: expect.arrayContaining([
              "docs/方案.md",
              "output/今天 第一版.png",
              "/Users/demo/ai workspace/sample-app/报告 初稿.pdf",
            ]),
          }),
        );
      });

      // Local document paths inside user bubble must be clickable and open FileDrawer preview
      const docBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("docs/方案.md"));
      expect(docBtn).toBeTruthy();
      await act(async () => docBtn!.click());
      expect(useWorkbench.getState().pendingFilePreview).toMatchObject({
        nodeId: "node-demo-mac",
        projectId: "proj-sample",
        threadId: "thread-user-paths",
        relPath: "docs/方案.md",
      });

      const pdfBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("报告 初稿.pdf"));
      expect(pdfBtn).toBeTruthy();
      await act(async () => pdfBtn!.click());
      expect(useWorkbench.getState().pendingFilePreview).toMatchObject({
        nodeId: "node-demo-mac",
        projectId: "proj-sample",
        relPath: "报告 初稿.pdf",
      });

      // Local image path inside user bubble must preview inline via loadFileRawBlobUrl
      await vi.waitFor(() => {
        expect(blobSpy).toHaveBeenCalledWith(
          "node-demo-mac",
          "proj-sample",
          "output/今天 第一版.png",
          expect.anything(),
          "thread-user-paths",
          undefined,
        );
        expect(host.querySelector('img[data-lightbox-image="true"]')?.getAttribute("src")).toBe(
          "blob:https://demo.local/user-pasted-img",
        );
      });
    } finally {
      useWorkbench.setState(initial, true);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("Item #6: persists uploaded draft attachments across page reload so previously uploaded draft files restore cleanly", async () => {
    const draftKey = "node-demo-wsl:thread-reload-draft";
    const uploadedAtt = {
      relPath: ".syn/attachments/00000000-0000-4000-8000-000000000099-reload-shot.png",
      name: "reload-shot.png",
      mimeType: "image/png",
      sizeBytes: 128,
    };

    try {
      writeDraftEntries(draftKey, [{ kind: "uploaded", attachment: uploadedAtt }]);
      expect(getDraftAttachments(draftKey)).toEqual([{ kind: "uploaded", attachment: uploadedAtt }]);

      // Simulate full page reload by re-importing draftAttachments with fresh module memory
      vi.resetModules();
      const reloadedModule = await import("../src/renderer/store/draftAttachments");
      const restored = reloadedModule.getDraftAttachments(draftKey);
      expect(restored).toHaveLength(1);
      expect(restored[0]).toMatchObject({
        kind: "uploaded",
        attachment: { relPath: uploadedAtt.relPath, name: uploadedAtt.name },
      });
    } finally {
      clearDraftAttachments(draftKey);
      try {
        localStorage.clear();
        sessionStorage.clear();
      } catch {
        /* ignore */
      }
    }
  });
});
