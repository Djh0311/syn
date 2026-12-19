// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DraftChatView, clearDraftAttachments, getDraftAttachments } from "../src/renderer/features/chat/ChatView";
import * as wb from "../src/renderer/store/workbenchStore";
import { draftChatScopeKey, getComposerEntry, pushComposerFragment, useComposerEnhancements } from "../src/renderer/store/composerEnhancements";
import { KernelSnapshot } from "../src/shared/protocol";
import { ensureTestStorage } from "./testStorage";

vi.mock("../src/shared/remoteClient", async load => ({ ...await load<typeof import("../src/shared/remoteClient")>(),
  RemoteSocketCoordinator: class { start() {} dispose() {} } }));
const config = { nodeId: "node", label: "fixture", baseUrl: "http://fixture.test", token: "", isLocal: false };
const stamp = new Date().toISOString();
const snapshot = KernelSnapshot.parse({ epoch: "epoch", seq: 1, machine: { machineId: "node", hostname: "fixture", displayName: "fixture", osKind: "linux" },
  projects: [{ projectId: "p", machineId: "node", name: "项目", cwd: "/fixture", createdAt: stamp, updatedAt: stamp }],
  entries: [{ id: "agent", label: "agent", installed: true, command: "fixture", models: [{ modelId: "mock", name: "Mock" }], capabilities: { mcp: false, loadSession: true, cancel: true } }],
  threads: [], pendingApprovals: [], touchedFilesByThread: {} });
const createdThread = { threadId: "created-thread", projectId: "p", entryId: "agent", title: "created", status: "idle" as const, archived: false, createdAt: stamp, updatedAt: stamp, lastActivityAt: stamp };
const node: wb.NodeView = { config, status: "online", snapshot };
let root: ReturnType<typeof createRoot>;
const newDraftKey = "node:created-thread";
async function renderDraft() { await act(async () => root.render(h(DraftChatView, { draft: wb.useWorkbench.getState().draftChat! }))); }
async function clickButton(textOrLabel: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes(textOrLabel) || b.getAttribute("aria-label") === textOrLabel);
  expect(button, textOrLabel).toBeTruthy();
  await act(async () => button!.click());
}
async function eventually(check: () => void) { await act(async () => { await vi.waitFor(check); }); }
function draftKey() {
  return draftChatScopeKey(wb.useWorkbench.getState().draftChat!);
}
beforeEach(async () => {
  ensureTestStorage();
  clearDraftAttachments();
  useComposerEnhancements.setState({ entries: {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async () => Response.json({}));
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fixture");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  window.synDesktop = { getBootstrap: async () => ({ nodes: [config] }) } as typeof window.synDesktop;
  await wb.bootstrap();
  delete window.synDesktop;
  wb.useWorkbench.setState({ nodes: { node }, selected: undefined, draftChat: undefined, savedDraftChat: undefined });
  vi.spyOn(wb, "createThread").mockResolvedValue(createdThread as never);
  vi.spyOn(wb, "selectThread").mockResolvedValue();
  vi.spyOn(wb, "sendMessageToNode").mockResolvedValue();
  vi.spyOn(wb, "setThreadContextEnabled").mockResolvedValue({} as never);
  expect(wb.startNewChat({ fresh: true })).toBe(true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("F-26 draft send uses the exact author text without interception or masking", async () => {
  const secret = "sk-proj-batch6aRawSecret123456";
  wb.updateDraftChat({ text: `token ${secret}` });
  await renderDraft();
  await clickButton("发送");
  await eventually(() => expect(wb.sendMessageToNode).toHaveBeenCalled());
  const body = vi.mocked(wb.sendMessageToNode).mock.calls[0][2];
  expect(body).toBe(`token ${secret}`);
});

it("F-01 long-paste fragments are included in the first draft send body", async () => {
  const fragment = `LINE-START\n${"long paste line\n".repeat(20)}LINE-END`;
  wb.updateDraftChat({ text: "prefix" });
  pushComposerFragment(draftKey(), fragment, "paste");
  await renderDraft();
  await clickButton("发送");
  await eventually(() => expect(wb.sendMessageToNode).toHaveBeenCalled());
  expect(vi.mocked(wb.sendMessageToNode).mock.calls[0][2]).toContain(fragment);
});

it("U1 DraftChatView removes first-run config button while preserving direct attachment and long-paste send", async () => {
  wb.updateDraftChat({ text: "body" });
  const fragment = `fragment-head\n${"x\n".repeat(16)}fragment-tail`;
  pushComposerFragment(draftKey(), fragment, "paste");
  await renderDraft();
  expect(document.querySelector('[data-testid="prepare-first-run-config"]')).toBeNull();
  expect(document.body.textContent).not.toContain("首轮配置");

  const input = document.querySelector<HTMLInputElement>('input[type=file][data-testid="composer-file-input"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["fixture"], "first.png", { type: "image/png" })] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  expect(getDraftAttachments(draftKey())).toHaveLength(1);
  expect(getComposerEntry(draftKey()).fragments.map(f => f.text)).toEqual([fragment]);

  vi.spyOn(wb, "uploadAttachment").mockResolvedValue({ relPath: ".syn/attachments/first.png", sizeBytes: 7, mimeType: "image/png" } as never);
  await clickButton("发送");
  await eventually(() => expect(wb.sendMessageToNode).toHaveBeenCalled());
  const sentArgs = vi.mocked(wb.sendMessageToNode).mock.calls[0];
  expect(sentArgs[2]).toContain(fragment);
  expect(sentArgs[7]).toHaveLength(1);
  expect(getDraftAttachments(newDraftKey)).toHaveLength(0);
});

it("F-13 draft chat composer locks target project and enables sending with a valid project", async () => {
  wb.updateDraftChat({ text: "待发送内容" });
  await renderDraft();
  expect(document.body.textContent).toContain("项目");
  expect(document.querySelector<HTMLButtonElement>('[aria-label="发送"]')?.disabled).toBe(false);
});
