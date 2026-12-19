// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, test, vi } from "vitest";
import { clearSearchHighlights, highlightQueryInElement } from "../src/renderer/store/transcriptHighlight";
import { AcpConfigOptionsBar } from "../src/renderer/widgets/ChatCore/AcpConfigOptionsBar";
import { FileDrawer } from "../src/renderer/widgets/FileDrawer";
import * as workbenchStore from "../src/renderer/store/workbenchStore";
import { toast } from "sonner";
import type { KernelSnapshot } from "../src/shared/protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

function mount(element: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  mountedRoot = root;
  mountedContainer = container;
  return container;
}

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot!.unmount());
    mountedRoot = null;
  }
  if (mountedContainer) {
    mountedContainer.remove();
    mountedContainer = null;
  }
  vi.restoreAllMocks();
});

describe("v026 Stage 5a UX UI components (5a-1, 5a-3, 5a-4)", () => {
  test("5a-1: TreeWalker highlight wraps matching terms across multiple text nodes, skips nested buttons, avoids XSS, and unwraps cleanly", () => {
    const div = document.createElement("div");
    const p = document.createElement("p");
    p.textContent = "历史原话：<img src=x onerror=alert(1)> 玄武岩断层锚点 测试完毕";
    const code = document.createElement("code");
    code.textContent = "玄武岩断层锚点";
    const btn = document.createElement("button");
    const span = document.createElement("span");
    span.textContent = "玄武岩断层锚点";
    btn.appendChild(span);
    div.append(p, code, btn);
    document.body.appendChild(div);

    const hits = highlightQueryInElement(div, "玄武岩断层锚点");
    // MF-6 regression: both <p> and consecutive <code> highlighted (2 hits), while nested <button><span> skipped!
    expect(hits).toBe(2);
    const marks = div.querySelectorAll('mark[data-search-highlight="true"]');
    expect(marks).toHaveLength(2);
    expect(btn.querySelector("mark")).toBeNull();
    // Ensure XSS payload stayed plain text, never parsed into an <img> element
    expect(div.querySelector("img")).toBeNull();

    clearSearchHighlights(div);
    expect(div.querySelectorAll("mark")).toHaveLength(0);
    expect(p.textContent).toBe("历史原话：<img src=x onerror=alert(1)> 玄武岩断层锚点 测试完毕");
    expect(code.textContent).toBe("玄武岩断层锚点");
    div.remove();
  });

  test("5a-3: FileDrawer Diff view renders clickable line numbers and inserts exact @file#L42 into active thread composer", async () => {
    const project = {
      projectId: "proj-1",
      name: "demo-repo",
      cwd: "/tmp/demo-repo",
      createdAt: "2026-12-05T00:00:00Z",
      updatedAt: "2026-12-05T00:00:00Z",
      archived: false,
    };
    const thread = {
      threadId: "thread-1",
      projectId: "proj-1",
      title: "测试对话",
      entryId: "agy",
      status: "idle" as const,
      originKind: "user" as const,
      archived: false,
      queuedCount: 0,
      createdAt: "2026-12-05T00:00:00Z",
      updatedAt: "2026-12-05T00:00:00Z",
      lastActivityAt: "2026-12-05T00:00:00Z",
    };
    const snapshot = {
      machine: { machineId: "node-1", label: "WSL", osKind: "wsl" },
      projects: [project],
      threads: [thread],
      touchedFilesByThread: {
        "thread-1": [{ relPath: "src/demo.ts", updatedAt: "2026-12-05T00:00:00Z" }],
      },
      entries: [],
      bots: [],
      terminals: [],
      schedules: [],
      tools: [],
      notifications: [],
      commands: [],
      pendingGavels: [],
      pendingApprovals: [],
      modules: [],
      settings: {},
      version: "0.2.6",
      epoch: "e1",
      seq: 1,
    } as unknown as KernelSnapshot;

    const node: workbenchStore.NodeView = {
      config: { nodeId: "node-1", label: "WSL", baseUrl: "http://127.0.0.1:18940", token: "fixture", isLocal: true },
      status: "online",
      snapshot,
    };

    workbenchStore.useWorkbench.setState({
      selected: { nodeId: "node-1", threadId: "thread-1" },
      draftsByThread: { "node-1:thread-1": "请看这里" },
      nodes: { "node-1": node },
    });

    vi.spyOn(workbenchStore, "loadProjectFiles").mockResolvedValue({
      dir: "",
      entries: [{ name: "demo.ts", relPath: "src/demo.ts", isDir: false, sizeBytes: 128 }],
    });
    vi.spyOn(workbenchStore, "loadFilePreview").mockResolvedValue({
      relPath: "src/demo.ts",
      absPath: "/tmp/demo-repo/src/demo.ts",
      kind: "text",
      mimeType: "text/plain",
      sizeBytes: 128,
      truncated: false,
      contentText: "const a = 1;\nconst b = 2;\n",
    });
    vi.spyOn(workbenchStore, "loadFileDiff").mockResolvedValue({
      relPath: "src/demo.ts",
      isGitRepo: true,
      hasDiff: true,
      unifiedDiff: "@@ -41,2 +41,3 @@\n const a = 1;\n+const x = 42;\n return a;",
      lines: [
        { kind: "hunk", oldLine: null, newLine: null, text: "@@ -41,2 +41,3 @@" },
        { kind: "context", oldLine: 41, newLine: 41, text: "const a = 1;" },
        { kind: "add", oldLine: null, newLine: 42, text: "const x = 42;" },
        { kind: "context", oldLine: 42, newLine: 43, text: "return a;" },
      ],
      truncated: false,
    });

    const container = mount(<FileDrawer node={node} thread={thread} />);
    await vi.waitFor(() => expect(container.querySelector('[data-project-file="src/demo.ts"]')).toBeTruthy());

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-project-file="src/demo.ts"]')!.click();
    });
    await vi.waitFor(() => expect(container.querySelector('[data-testid="file-preview-mode-diff"]')).toBeTruthy());

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="file-preview-mode-diff"]')!.click();
    });
    await vi.waitFor(() => expect(container.querySelector('[data-diff-line="42"]')).toBeTruthy());

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-diff-line="42"]')!.click();
    });

    expect(workbenchStore.useWorkbench.getState().draftsByThread["node-1:thread-1"]).toBe(
      "请看这里 @src/demo.ts#L42 ",
    );

    // MF-4 regression: when draftChat (New Chat) is open while background selected thread exists, line click inserts into draftChat!
    workbenchStore.useWorkbench.setState({
      draftChat: { nodeId: "node-1", projectId: "proj-1", entryId: "agy", text: "新建草稿" } as any,
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-diff-line="42"]')!.click();
    });
    expect(workbenchStore.useWorkbench.getState().draftChat?.text).toBe("新建草稿 @src/demo.ts#L42 ");
    expect(workbenchStore.useWorkbench.getState().draftsByThread["node-1:thread-1"]).toBe(
      "请看这里 @src/demo.ts#L42 ",
    );
    workbenchStore.useWorkbench.setState({ draftChat: undefined });
  });

  test("5a-4: switching AGY effort mid-session shows non-blocking cache-loss toast without any confirm dialog", async () => {
    const confirmSpy = vi.fn(() => true);
    const origConfirm = window.confirm;
    window.confirm = confirmSpy;
    const toastInfoSpy = vi.spyOn(toast, "info").mockImplementation(() => "toast-id");
    const setOptSpy = vi.spyOn(workbenchStore, "setThreadConfigOption").mockResolvedValue({
      runtime: { configOptions: [] },
    } as any);

    try {
      const container = mount(
        <AcpConfigOptionsBar
          nodeId="node-1"
          threadId="thread-agy"
          entryId="agy"
          hasActiveSession={true}
          configOptions={[
            {
              id: "thought_level",
              name: "思考档位",
              category: "thought_level",
              type: "select",
              interactive: true,
              currentValue: "high",
              options: [
                { value: "high", name: "高" },
                { value: "low", name: "低" },
              ],
            },
          ]}
        />,
      );

      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="思考档位"]')!;
      expect(trigger).toBeTruthy();
      trigger.getBoundingClientRect = () =>
        ({ top: 40, bottom: 64, left: 40, right: 120, width: 80, height: 24, x: 40, y: 40, toJSON: () => ({}) }) as DOMRect;

      await act(async () => {
        trigger.click();
      });
      await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]').length).toBeGreaterThan(0));

      const lowOpt = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((el) =>
        el.textContent?.includes("低"),
      )!;
      expect(lowOpt).toBeTruthy();
      await act(async () => {
        lowOpt.click();
      });

      await vi.waitFor(() => expect(setOptSpy).toHaveBeenCalledWith("node-1", "thread-agy", "thought_level", "low"));
      expect(toastInfoSpy).toHaveBeenCalledWith(
        "切换 AGY 思考档会丢失提示词缓存",
        expect.objectContaining({ id: "agy-effort-cache-loss" }),
      );
      // Hard requirement: ZERO blocking confirm dialog!
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    } finally {
      window.confirm = origConfirm;
    }
  });
});
