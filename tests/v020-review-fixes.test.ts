// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { BotShortcut } from "../src/renderer/widgets/AppShell/BotShortcut";
import { SpotlightApp } from "../src/renderer/SpotlightApp";
import { FollowUpQueueBar } from "../src/renderer/widgets/ChatCore/FollowUpQueueBar";
import { FeishuEventsSettings } from "../src/renderer/features/settings/FeishuEventsSettings";
import { PageHeader, RightPanelContext } from "../src/renderer/ui";
import RichText from "../src/renderer/widgets/ChatCore/MarkdownBody";
import * as workbench from "../src/renderer/store/workbenchStore";
import { pushComposerFragment, setComposerFragments } from "../src/renderer/store/composerEnhancements";
import { handle as gatewayHandle } from "../src/kernel/modules/gateway";
import { ModuleHost } from "../src/kernel/moduleHost";
import { defineDomain, OperationFailure } from "../src/kernel/modules/domain";
import { httpError } from "../src/kernel/db";

const cleanups: (() => void)[] = [];
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
});
afterEach(() => {
  cleanups.splice(0).reverse().forEach((fn) => fn());
  vi.restoreAllMocks();
});

async function mount(el: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return host;
}

describe("v0.2.0 review fixes (R-01, R-02, R-03, R-05, R-06)", () => {
  it("R-01/F-26: BotShortcut sends text verbatim and preserves long-paste fragments", async () => {
    const fakeState = {
      nodes: {
        n1: {
          config: { nodeId: "n1", label: "WSL", isLocal: true },
          status: "online",
          snapshot: {
            seq: 1,
            epoch: 1,
            bots: [{ botId: "b1", name: "总控助理", activeThreadId: "t-bot" }],
            threads: [{ threadId: "t-bot", botId: "b1", projectId: "p-sys", status: "idle", lastActivityAt: "2026-11-27T00:00:00Z" }],
            projects: [{ projectId: "p-sys", name: "Syn 机器人内部会话", cwd: "/tmp/bots", isSystem: true }],
            entries: [],
          },
        },
      },
      botItemsByThread: { "n1:t-bot": [] },
      selectedWorkflowIdsByKey: {},
      selected: null,
      items: [],
    };
    vi.spyOn(workbench, "useWorkbench").mockImplementation((sel: any) => sel(fakeState));
    vi.spyOn(workbench, "retainBotView").mockReturnValue(() => {});
    vi.spyOn(workbench, "loadBotThreadDetail").mockResolvedValue(undefined as never);
    const submitSpy = vi.spyOn(workbench, "submitBotMessage").mockResolvedValue(undefined as never);

    const host = await mount(React.createElement(BotShortcut, { open: true, setOpen: () => {}, openFull: () => {} }));
    const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();

    // 1) F-26: credential-shaped text is sent verbatim with no interception banner.
    const rawSecret = "token is sk-test1234567890abcdef1234567890abcd";
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, rawSecret);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("打码发送"))).toBe(false);
    expect(submitSpy).toHaveBeenCalledTimes(1);
    const firstArg = submitSpy.mock.calls[0][2] as unknown;
    expect(typeof firstArg === "string" ? firstArg : (firstArg as { text?: string })?.text).toBe(rawSecret);

    // 2) Long-paste fragment alone submits on first click
    submitSpy.mockClear();
    const longPaste = Array.from({ length: 16 }, (_, i) => "line-" + i).join("\n");
    await act(async () => {
      pushComposerFragment("bot:n1:b1", longPaste, "paste");
    });
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(submitSpy).toHaveBeenCalledTimes(1);
    const secondArg = submitSpy.mock.calls[0][2] as unknown;
    expect(typeof secondArg === "string" ? secondArg : (secondArg as { text?: string })?.text).toContain("line-15");
    setComposerFragments("bot:n1:b1", []);
  });

  it("R-02: gateway upstream 502/504 on accountAction and GET quotas returns OperationFailure without degrading gateway module", async () => {
    const host = new ModuleHost({} as never);
    let mode: "fail502" | "failTimeout" | "ok" = "fail502";
    const ctx: any = {
      control: {
        resolveAccountTarget: async () => "local",
        accountAdmin: {
          accountAction: async () => {
            if (mode === "fail502") throw httpError(502, "Native reset request failed HTTP 502");
            return { ok: true };
          },
          listAccounts: async () => ({ error: null, accounts: [] }),
        },
      },
      gateway: {
        getQuotas: async () => {
          if (mode === "failTimeout") {
            const err = new Error("The operation was aborted due to timeout");
            err.name = "TimeoutError";
            throw err;
          }
          return { sources: [] };
        },
      },
      definitions: [],
      bus: { emit: vi.fn() },
    };
    const mod = defineDomain("gateway", ["gateway"], gatewayHandle);
    host.register(mod);
    await host.initAll(ctx);

    const reqBase: any = {
      section: "gateway",
      url: new URL("http://localhost/api/gateway/accounts/reset-quota"),
      current: () => ({ options: {} }),
      setUndo: vi.fn(),
      recordConfigHash: vi.fn(),
      rest: [],
    };
    const res1 = await host.runGuarded("gateway", () =>
      gatewayHandle(ctx, { ...reqBase, id: "accounts", action: "reset-quota", method: "POST", data: { agent: "codex", email: "a@b.c", cardId: "c1" } }),
    );
    expect(res1).toBeInstanceOf(OperationFailure);
    expect(((res1 as OperationFailure).error as any).statusCode ?? ((res1 as OperationFailure).error as any).status).toBe(502);
    const gwState = () => host.listModuleStates().find((m) => m.id === "gateway")?.status;
    expect(gwState()).toBe("healthy");

    mode = "failTimeout";
    const res2 = await host.runGuarded("gateway", () =>
      gatewayHandle(ctx, { ...reqBase, id: "quotas", action: undefined, method: "GET", data: {} }),
    );
    expect(res2).toBeInstanceOf(OperationFailure);
    expect(((res2 as OperationFailure).error as any).statusCode ?? ((res2 as OperationFailure).error as any).status).toBe(504);
    expect(gwState()).toBe("healthy");

    mode = "ok";
    const res3 = await host.runGuarded("gateway", () =>
      gatewayHandle(ctx, { ...reqBase, id: "quotas", action: undefined, method: "GET", data: {} }),
    );
    expect(res3).toEqual({ sources: [] });
    expect(gwState()).toBe("healthy");
  });

  it("R-03: Spotlight binds persistent bot instead of creating ordinary threads on isSystem project, and refuses send when unbound", async () => {
    const createSpy = vi.spyOn(workbench, "createThread").mockResolvedValue({ threadId: "t-spot" } as never);
    const submitBotSpy = vi.spyOn(workbench, "submitBotMessage").mockResolvedValue({ threadId: "t-bot-1", runId: "r-1" } as never);
    vi.spyOn(workbench, "bootstrap").mockResolvedValue(undefined as never);
    vi.spyOn(workbench, "disableDesktopNotifications").mockImplementation(() => {});
    vi.spyOn(workbench, "draftDefaults").mockReturnValue({ entryId: "agy" } as never);
    vi.spyOn(workbench, "retainBotView").mockReturnValue(() => {});
    vi.spyOn(workbench, "loadBotThreadDetail").mockResolvedValue(undefined as never);
    vi.spyOn(workbench, "governanceClient").mockReturnValue({
      request: async () => ({ available: false, reason: "off", items: [] }),
    } as never);

    // Case 1: persistent mascot bot available alongside system + user projects -> sends through persistent bot, never createThread on isSystem
    const state1: any = {
      nodes: {
        local: {
          config: { nodeId: "local", isLocal: true },
          status: "online",
          snapshot: {
            projects: [
              { projectId: "p-sys", name: "Syn 机器人内部会话", cwd: "/tmp/bots", isSystem: true },
              { projectId: "p-user", name: "工作项目", cwd: "/tmp/work", isSystem: false },
            ],
            bots: [
              { botId: "b-mascot", name: "桌宠助理", mode: "persistent", enabled: true, entryId: "agy", activeThreadId: null },
            ],
            threads: [],
            pendingApprovals: [],
          },
        },
      },
      botItemsByThread: {},
      selectedWorkflowIdsByKey: {},
      selected: null,
      items: [],
    };
    vi.spyOn(workbench, "useWorkbench").mockImplementation((sel: any) => sel(state1));
    const host1 = await mount(React.createElement(SpotlightApp));
    const ta1 = host1.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta1, "hello");
      ta1.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const send1 = [...host1.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "发送" || b.textContent?.includes("发送"));
    await act(async () => { send1!.click(); });
    expect(submitBotSpy).toHaveBeenCalledWith("local", "b-mascot", expect.objectContaining({ text: "hello" }));
    expect(createSpy).not.toHaveBeenCalled();

    // Case 2: only system project and no persistent bot -> refuses send and never creates a thread on isSystem
    submitBotSpy.mockClear();
    createSpy.mockClear();
    state1.nodes.local.snapshot.projects = [{ projectId: "p-sys", name: "Syn 机器人内部会话", cwd: "/tmp/bots", isSystem: true }];
    state1.nodes.local.snapshot.bots = [];
    const host2 = await mount(React.createElement(SpotlightApp));
    const ta2 = host2.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta2, "hello");
      ta2.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const send2 = [...host2.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "发送" || b.textContent?.includes("发送"));
    if (send2) await act(async () => { send2.click(); });
    expect(createSpy).not.toHaveBeenCalled();
    expect(submitBotSpy).not.toHaveBeenCalled();
  });

  it("R-05: RichText ProjectImage uses explicit nodeId/projectId/threadId instead of global selected thread", async () => {
    const fakeState: any = {
      selected: { nodeId: "node-A", threadId: "thread-A" },
      nodes: {
        "node-A": {
          config: { nodeId: "node-A", isLocal: true },
          snapshot: {
            projects: [{ projectId: "proj-A", cwd: "/a" }],
            threads: [{ threadId: "thread-A", projectId: "proj-A" }],
          },
        },
        "node-B": {
          config: { nodeId: "node-B", isLocal: false },
          snapshot: {
            projects: [{ projectId: "proj-B", cwd: "/b" }],
            threads: [{ threadId: "thread-B", projectId: "proj-B" }],
          },
        },
      },
    };
    vi.spyOn(workbench, "useWorkbench").mockImplementation((sel: any) => sel(fakeState));
    const blobSpy = vi.spyOn(workbench, "loadFileRawBlobUrl").mockResolvedValue("blob:http://localhost/img-b");

    await mount(React.createElement(RichText, { text: "![图](result.png)", nodeId: "node-B", projectId: "proj-B", threadId: "thread-B" }));
    expect(blobSpy.mock.calls[0]?.slice(0, 5)).toEqual(["node-B", "proj-B", "result.png", expect.any(AbortSignal), "thread-B"]);
  });

  it("R-06: useNodeRead keeps previous data visible when key stays stable across version bump", async () => {
    const reads: number[] = [];
    let resolveSecond!: (v: string[]) => void;
    function Harness({ version }: { version: number }) {
      const read = React.useCallback(async () => {
        reads.push(version);
        if (version === 1) return ["q1"];
        return await new Promise<string[]>((r) => { resolveSecond = r; });
      }, [version]);
      const state = workbench.useNodeRead("n1:t1", version, read);
      return React.createElement("div", { "data-testid": "val" }, JSON.stringify(state?.data ?? null));
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => { act(() => root.unmount()); host.remove(); });

    await act(async () => root.render(React.createElement(Harness, { version: 1 })));
    expect(host.textContent).toBe('["q1"]');

    // While refresh is in-flight with same stable key, previous data remains rendered
    await act(async () => root.render(React.createElement(Harness, { version: 2 })));
    expect(host.textContent).toBe('["q1"]');

    await act(async () => { resolveSecond(["q1", "q2"]); });
    expect(host.textContent).toBe('["q1","q2"]');
  });

  it("UI-01..UI-05: FollowUpQueueBar bounds height, attention badge lives in RightPanelButton, Spotlight syncs light theme, Feishu uses .field without 内核", async () => {
    // UI-01: FollowUpQueueBar has max-h + overflow-y-auto scroll region
    const rows = Array.from({ length: 25 }, (_, i) => ({
      requestId: "r" + i,
      runId: "run" + i,
      text: "追问 " + i,
      workflowIds: [],
      referencedThreadIds: [],
    }));
    const fqHost = await mount(React.createElement(FollowUpQueueBar, { queuedMessages: rows, change: async () => {} }));
    const section = fqHost.querySelector('section[aria-label="追问队列"]')!;
    expect(section.className).toContain("max-h-");
    expect(section.querySelector(".overflow-y-auto")).toBeTruthy();

    // UI-02: PageHeader renders global search & history-undo buttons in header flow (not fixed)
    const openSearch = vi.fn();
    const openHistoryUndo = vi.fn();
    const hdrHost = await mount(
      React.createElement(
        RightPanelContext.Provider,
        { value: { open: false, toggle: () => {}, openSearch, openHistoryUndo } },
        React.createElement(PageHeader, { title: "对话" }),
      ),
    );
    const searchBtn = hdrHost.querySelector<HTMLButtonElement>('[data-testid="global-search-btn"]');
    const histBtn = hdrHost.querySelector<HTMLButtonElement>('[data-testid="global-history-undo-btn"]');
    expect(searchBtn).toBeTruthy();
    expect(histBtn).toBeTruthy();
    await act(async () => searchBtn!.click());
    await act(async () => histBtn!.click());
    expect(openSearch).toHaveBeenCalledTimes(1);
    expect(openHistoryUndo).toHaveBeenCalledTimes(1);

    // UI-03 + UI-05: Spotlight applies .light class when node settings theme === "light" and never exposes "内核"
    document.documentElement.classList.remove("light");
    vi.spyOn(workbench, "bootstrap").mockRejectedValueOnce(new Error("down"));
    vi.spyOn(workbench, "disableDesktopNotifications").mockImplementation(() => {});
    vi.spyOn(workbench, "governanceClient").mockReturnValue({
      request: async () => ({ available: false, reason: "off", items: [] }),
    } as never);
    const spotState: any = {
      nodes: {
        local: {
          config: { nodeId: "local", isLocal: true },
          status: "online",
          snapshot: { settings: { theme: "light" }, projects: [], threads: [], pendingApprovals: [] },
        },
      },
      selectedWorkflowIdsByKey: {},
      selected: null,
      items: [],
    };
    vi.spyOn(workbench, "useWorkbench").mockImplementation((sel: any) => sel(spotState));
    const spotHost = await mount(React.createElement(SpotlightApp));
    expect(document.documentElement.classList.contains("light")).toBe(true);
    expect(spotHost.textContent).not.toContain("内核");
    document.documentElement.classList.remove("light");

    // UI-04 + UI-05: FeishuEventsSettings applies .field and avoids "内核"
    vi.spyOn(workbench, "governanceClient").mockReturnValue({
      request: async () => ({
        configured: false,
        enabled: false,
        events: { complete: true },
        quietHours: { enabled: false, start: "23:00", end: "08:00" },
        cooldownSec: 60,
      }),
    } as never);
    const feishuHost = await mount(React.createElement(FeishuEventsSettings, { nodeId: "local" }));
    const inputs = [...feishuHost.querySelectorAll("input")];
    expect(inputs.length).toBeGreaterThanOrEqual(5);
    expect(inputs.every((i) => i.className.includes("field"))).toBe(true);
    expect(feishuHost.textContent).toContain("启用飞书通知");
    expect(feishuHost.textContent).toContain("静默时段（本机时间）");
    expect(feishuHost.textContent).not.toContain("内核");
  });
});
