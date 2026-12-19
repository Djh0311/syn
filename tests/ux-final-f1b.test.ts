// @vitest-environment happy-dom
import { act, createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { ChatComposer, type ChatComposerProps } from "../src/renderer/widgets/ChatCore/ChatComposer";
import { TerminalPane } from "../src/renderer/widgets/AppShell/TerminalPane";
import * as store from "../src/renderer/store/workbenchStore";
import { KernelSnapshot, type TranscriptItem } from "../src/shared/protocol";
import { checkSecrets } from "../src/shared/redaction";
import { useComposerEnhancements, getComposerEntry, saveComposerDraft, draftStorageKey } from "../src/renderer/store/composerEnhancements";

const terminal = vi.hoisted(() => ({ selection: "", changed: () => {}, write: vi.fn(), paste: vi.fn(), dispose: vi.fn(), input: vi.fn() }));
vi.mock("@xterm/xterm", () => ({ Terminal: vi.fn() }));
vi.mock("../src/renderer/store/terminalCache", () => ({
  rememberedTerminal: () => "term", rememberTerminal: vi.fn(),
  terminalSession: () => ({ container: document.createElement("div"), fit: vi.fn(), term: {
    options: {}, getSelection: () => terminal.selection,
    onSelectionChange: (cb: () => void) => { terminal.changed = cb; return { dispose: terminal.dispose }; },
    write: terminal.write, paste: terminal.paste,
    get buffer() { throw new Error("Must not inspect terminal buffer"); },
  } }),
}));
const at = new Date().toISOString();
const snapshot = KernelSnapshot.parse({ epoch: "e", seq: 1, machine: { machineId: "n", hostname: "n", displayName: "n", osKind: "linux" },
  pendingApprovals: [], touchedFilesByThread: {}, settings: {}, entries: [], projects: [{ projectId: "p", machineId: "n", name: "P", cwd: "/tmp", createdAt: at, updatedAt: at }],
  threads: ["t", "other"].map(threadId => ({ threadId, projectId: "p", title: threadId, entryId: "a", status: "idle", archived: false, createdAt: at, updatedAt: at, lastActivityAt: at })),
  terminals: [{ terminalId: "term", cwd: "/tmp", shell: "bash", cols: 80, rows: 24, lastActivityAt: at, projectId: "p", threadId: "t", title: "shell", status: "running", createdAt: at, updatedAt: at }],
});
const node = { config: { nodeId: "n", label: "n", baseUrl: "http://localhost", token: "", isLocal: true }, status: "online", snapshot } as store.NodeView;
let root: ReturnType<typeof createRoot>;
let props: Partial<ChatComposerProps>;
const sent = vi.fn();
const refsChanged = vi.fn();
let parentChange: (value: string) => void;
const initial = store.useWorkbench.getState();
function Harness({ id = "n:t", initialText = "", terminalPane = false }: { id?: string; initialText?: string; terminalPane?: boolean }) {
  const [value, setValue] = useState(initialText);
  parentChange = setValue;
  const [refs, setRefs] = useState<string[]>([]);
  return h("div", {}, h(ChatComposer, { value, onChange: setValue, onSend: sent, canSend: !!value.trim(), draftKey: id,
    mentions: { threadId: "t", snapshot, refs, changeRefs: r => { refsChanged(r); setRefs(r); }, command: vi.fn() }, ...props }),
    terminalPane ? h(TerminalPane, { node, projectId: "p", threadId: "t" }) : null);
}
const render = async (options = {}) => act(async () => root.render(h(Harness, options)));
const field = () => document.querySelector("textarea")!;
const button = (text: string) => [...document.querySelectorAll("button")].find(b => b.textContent?.includes(text))!;
const click = async (text: string) => act(async () => button(text).click());
async function fill(text: string, caret = text.length) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), text);
    field().setSelectionRange(caret, caret);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function key(key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  await act(async () => field().dispatchEvent(event));
  return event;
}
async function paste(text: string) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
  await act(async () => field().dispatchEvent(event));
  return event;
}
async function drop(raw: string, files: File[] = []) {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { getData: () => raw, files } });
  await act(async () => field().dispatchEvent(event));
}
beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() { return data.size; }, key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); }, clear: () => data.clear(),
  });
  props = {}; sent.mockReset(); refsChanged.mockReset();
  terminal.selection = ""; terminal.write.mockClear(); terminal.paste.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => { cb(); return 1; });
  store.useWorkbench.setState({ ...initial, selected: { nodeId: "n", threadId: "t" }, nodes: { n: node } }, true);
  useComposerEnhancements.setState({ entries: {} });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("isolates node/thread drafts, restores on switching and remount, clears after send", async () => {
  await render(); await fill("first"); await render({ id: "m:t" }); expect(field().value).toBe("");
  await fill("second"); await render({ id: "n:t" }); expect(field().value).toBe("first");
  await render({ id: "n:other" }); expect(field().value).toBe("");
  await render(); expect(field().value).toBe("first");
  await key("Enter"); expect(sent).toHaveBeenCalledWith({ queued: false });
  expect(JSON.parse(localStorage.getItem(draftStorageKey("n:t"))!).draft.text).toBe("first");
  await act(async () => parentChange("")); // Parent confirms successful delivery.
  expect(localStorage.getItem(draftStorageKey("n:t"))).toBeNull();
  expect(getComposerEntry("m:t").draft?.text).toBe("second");
  await act(async () => root.render(null)); await render({ id: "m:t" }); expect(field().value).toBe("second");
});
it("reloads safe persisted data from storage and tolerates unavailable storage", () => {
  const draft = { text: "saved", refs: ["other"], workflows: ["w"], cursor: 2, fragments: [] };
  saveComposerDraft("n:t", draft); useComposerEnhancements.setState({ entries: {} });
  expect(getComposerEntry("n:t").draft).toEqual(draft);
  vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("quota"); });
  expect(() => saveComposerDraft("x:t", draft)).not.toThrow();
});
it("Ctrl+S and Cmd+Shift+S stash multiple entries and restore refs/workflows/caret", async () => {
  await render(); await fill("draft one", 2); await drop(JSON.stringify({ threadId: "other" }));
  store.setThreadWorkflows("n:t", ["workflow"]);
  expect((await key("s", { ctrlKey: true })).defaultPrevented).toBe(true);
  expect(field().value).toBe(""); await fill("draft two"); await key("S", { metaKey: true, shiftKey: true });
  expect(getComposerEntry("n:t").stashes).toHaveLength(2);
  await click("draft one"); expect(field().value).toBe("draft one");
  expect(field().selectionStart).toBe(2);
  expect(refsChanged).toHaveBeenLastCalledWith(["other"]);
  expect(store.useWorkbench.getState().selectedWorkflowIdsByKey["n:t"]).toEqual(["workflow"]);
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="删除草稿 1"]')!.click());
  expect(getComposerEntry("n:t").stashes).toHaveLength(0);
});
const secrets = ["sk-" + "a".repeat(25), "ghp_" + "b".repeat(25), "Bearer " + "c".repeat(25), "npm publish --token=$NPM_TOKEN", "ls ./sk-proj-notes-folder-2026", "./deploy.sh --token=abcdefgh"];
it.each(secrets)("persists credential-shaped drafts and stashes verbatim: %s", async secret => {
  await render(); await fill("safe previous"); await fill(secret);
  expect(localStorage.getItem(draftStorageKey("n:t"))).toContain(secret);
  await key("s", { ctrlKey: true });
  expect(localStorage.getItem(draftStorageKey("n:t"))).toContain(secret);
  expect(getComposerEntry("n:t").stashes[0].text).toBe(secret);
});
const history: TranscriptItem[] = [
  { type: "user", threadId: "t", itemId: "1", text: "old", createdAt: at, referencedThreads: [{ threadId: "other", title: "Other" }], workflows: [{ id: "w", title: "W" }] },
  { type: "assistant", threadId: "t", itemId: "2", text: "ignore" },
  { type: "user", threadId: "t", itemId: "3", text: "recent", createdAt: at },
] as TranscriptItem[];
it("history recalls only users, restores references/workflows and the original draft", async () => {
  props.historyItems = history; await render(); await key("ArrowUp"); expect(field().value).toBe("recent");
  field().setSelectionRange(0, 0); await key("ArrowUp"); expect(field().value).toBe("old");
  expect(refsChanged).toHaveBeenLastCalledWith(["other"]); expect(store.useWorkbench.getState().selectedWorkflowIdsByKey["n:t"]).toEqual(["w"]);
  field().setSelectionRange(0, 0); await key("ArrowDown"); expect(field().value).toBe("recent");
  field().setSelectionRange(0, 0); await key("ArrowDown"); expect(field().value).toBe("");
  await fill("scratch", 0); await key("ArrowUp"); field().setSelectionRange(0, 0); await key("ArrowDown"); expect(field().value).toBe("scratch");
});
it("history refuses mid-text cursor, IME composition, keyCode 229 and open popovers", async () => {
  props.historyItems = history; await render(); await fill("scratch", 3); await key("ArrowUp"); expect(field().value).toBe("scratch");
  await fill("", 0); await key("ArrowUp", { isComposing: true }); expect(field().value).toBe("");
  await key("ArrowUp", { keyCode: 229 }); expect(field().value).toBe("");
  await fill("@zzz"); field().setSelectionRange(0, 0); await key("ArrowUp"); expect(field().value).toBe("@zzz");
});
it("falls back to selected thread user messages", async () => {
  store.useWorkbench.setState({ items: history }); await render(); await key("ArrowUp"); expect(field().value).toBe("recent");
});
it.each([Array(15).fill("line").join("\r\n"), "x".repeat(1500), " \n".repeat(15) + "end\n"])("folds long paste and sends exact bytes", async text => {
  await render(); expect((await paste(text)).defaultPrevented).toBe(true);
  expect(button("📋 粘贴内容")).toBeTruthy(); expect(field().value).toBe("");
  await key("Enter"); expect(sent).toHaveBeenCalledWith({ queued: false, textOverride: text });
  expect(getComposerEntry("n:t").fragments).toHaveLength(0);
  expect(JSON.parse(localStorage.getItem(draftStorageKey("n:t"))!).draft.text).toBe(text);
  await act(async () => parentChange(""));
  expect(localStorage.getItem(draftStorageKey("n:t"))).toBeNull();
});
it.each([Array(14).fill("line").join("\n"), "x".repeat(1499)])("leaves short paste native", async text => {
  await render(); expect((await paste(text)).defaultPrevented).toBe(false); expect(button("📋 粘贴内容")).toBeUndefined();
});
it("expands paste without dropping leading/trailing characters or CRLF", async () => {
  const text = " \r\n".repeat(15) + "z\n"; await render(); await paste(text); await click("📋 粘贴内容");
  expect(getComposerEntry("n:t").draft?.text).toBe(text);
  // HTML textarea normalizes CRLF for display; controlled state retains the bytes.
  await key("Enter"); expect(getComposerEntry("n:t").fragments).toHaveLength(0);
  expect(sent).toHaveBeenCalled();
});
it("deduplicates dragged thread references and handles file callback/offline safely", async () => {
  await render(); await drop(JSON.stringify({ threadId: "other", nodeId: "n" })); await drop(JSON.stringify({ threadId: "other" }));
  expect(refsChanged).toHaveBeenLastCalledWith(["other"]);
  await drop("invalid"); expect(document.body.textContent).toContain("无法读取");
  const callback = vi.fn(); props.onDropFiles = callback; await render();
  const file = new File(["data"], "sample.txt"); await drop("", [file]); expect(callback).toHaveBeenCalledWith([file]);
  props.onDropFiles = undefined; store.useWorkbench.setState({ nodes: {} }); await render(); await drop("", [file]);
  expect(document.body.textContent).toContain("请先连接");
});
it.each(secrets)("sends credential-shaped text verbatim without interception: %s", async secret => {
  await render(); await fill(secret); expect(document.querySelector('[role="alert"]')).toBeNull();
  await key("Enter", { ctrlKey: true });
  expect(sent).toHaveBeenCalledTimes(1);
  expect(sent.mock.calls[0][0]).toEqual({ queued: true });
  expect(field().value).toBe(secret);
});
it("sends hidden paste fragments byte-for-byte even when they look credential-shaped", async () => {
  const text = secrets.join("\n") + "\n".repeat(15);
  await render(); await paste(text); expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(localStorage.getItem(draftStorageKey("n:t"))).toContain(secrets[0]);
  await key("Enter");
  expect(sent).toHaveBeenCalledTimes(1);
  expect(sent.mock.calls[0][0].textOverride).toBe(text);
});
it.each(["max token limit is 4096", "count tokens in chat", "Use 12345 token units", "There are 42 messages", "token budget is 1500", "The number 2026 is a year"])("does not warn for ordinary prose: %s", async text => {
  await render(); await fill(text); expect(document.querySelector('[role="alert"]')).toBeNull(); await key("Enter"); expect(sent).toHaveBeenCalledTimes(1);
});
it("terminal selection button and shortcut create focused capsules with ZERO PTY writes or buffer reads", async () => {
  const input = vi.spyOn(store, "sendTerminalInput").mockResolvedValue(undefined as never);
  await render({ terminalPane: true }); expect(button("问 AI")).toBeUndefined();
  terminal.selection = " \n "; await act(async () => terminal.changed()); expect(button("问 AI")).toBeUndefined();
  terminal.selection = "error: exact\r\ntrace\n"; await act(async () => terminal.changed()); await click("问 AI");
  expect(button("终端片段")).toBeTruthy(); expect(document.activeElement).toBe(field());
  expect(getComposerEntry("n:t").fragments[0].text).toBe(terminal.selection);
  const section = document.querySelector('[data-terminal-pane]')!;
  for (const modifiers of [{ ctrlKey: true }, { metaKey: true }]) {
    await act(async () => section.dispatchEvent(new KeyboardEvent("keydown", { key: "L", shiftKey: true, bubbles: true, ...modifiers })));
  }
  expect(getComposerEntry("n:t").fragments).toHaveLength(3);
  terminal.selection = ""; await act(async () => terminal.changed()); expect(button("问 AI")).toBeUndefined();
  expect(input).toHaveBeenCalledTimes(0); expect(terminal.write).toHaveBeenCalledTimes(0); expect(terminal.paste).toHaveBeenCalledTimes(0);
});

it("folds whitespace-only 15-line text without losing bytes", async () => {
  await render(); const text = "\r\n".repeat(14); await paste(text);
  expect(getComposerEntry("n:t").fragments[0].text).toBe(text);
});
it("derives its node/thread key without an explicit prop", async () => {
  props.draftKey = undefined; await render(); await fill("derived");
  expect(getComposerEntry("n:t").draft?.text).toBe("derived");
  expect(localStorage.getItem(draftStorageKey("n:t"))).toContain("derived");
});
it("rejects file attachment drops on unsupported surfaces without uploading, and unifies picker/drop on supported surfaces", async () => {
  const upload = vi.spyOn(store, "uploadAttachment").mockResolvedValue({ relPath: ".syn/attachments/sample.pdf", mimeType: "application/pdf", sizeBytes: 5 } as never);
  props.mentions = undefined;
  props.draftKey = "bot:test";
  await render();
  await fill("inspect ");
  await drop("", [new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" })]);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(upload).not.toHaveBeenCalled();
  expect(field().value).toBe("inspect ");
  expect(document.querySelector('[role="status"]')?.textContent).toContain("当前输入框不支持添加文件附件");

  const picked: File[][] = [];
  props.onDropFiles = (files) => { picked.push(files); };
  props.canSend = true;
  await render();
  const picker = document.querySelector<HTMLInputElement>('[data-testid="composer-file-input"]')!;
  expect(picker.getAttribute("accept")).toBeNull();
  const pdfFile = new File(["%PDF-1.4"], "picked.pdf", { type: "application/pdf" });
  Object.defineProperty(picker, "files", { value: [pdfFile], configurable: true });
  await act(async () => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(picked).toHaveLength(1);
  expect(picked[0][0].name).toBe("picked.pdf");
  expect(field().value).toBe("inspect ");
  await key("Enter");
  expect(sent).toHaveBeenCalledWith({ queued: false });
});
it("keeps a pasted capsule in the scratch draft across history navigation", async () => {
  props.historyItems = history; await render(); const text = "x".repeat(1500); await paste(text);
  await key("ArrowUp"); expect(getComposerEntry("n:t").fragments).toHaveLength(0);
  await key("ArrowDown"); expect(getComposerEntry("n:t").fragments[0].text).toBe(text);
});
it("never forwards empty or composing terminal shortcuts to the PTY", async () => {
  const input = vi.spyOn(store, "sendTerminalInput").mockResolvedValue(undefined as never);
  await render({ terminalPane: true });
  const section = document.querySelector('[data-terminal-pane]')!;
  await act(async () => section.dispatchEvent(new KeyboardEvent("keydown", { key: "L", ctrlKey: true, shiftKey: true, bubbles: true })));
  expect(getComposerEntry("n:t").fragments).toHaveLength(0);
  terminal.selection = "selected";
  await act(async () => section.dispatchEvent(new KeyboardEvent("keydown", { key: "L", ctrlKey: true, shiftKey: true, bubbles: true, isComposing: true })));
  expect(getComposerEntry("n:t").fragments).toHaveLength(0); expect(input).toHaveBeenCalledTimes(0);
});

it("no-op send retains the ordinary draft across remount until the parent confirms success", async () => {
  await render(); await fill("retry this draft"); await key("Enter");
  expect(sent).toHaveBeenCalledTimes(1);
  expect(JSON.parse(localStorage.getItem(draftStorageKey("n:t"))!).draft.text).toBe("retry this draft");
  await act(async () => root.render(null)); await render();
  expect(field().value).toBe("retry this draft");
  await act(async () => parentChange(""));
  expect(localStorage.getItem(draftStorageKey("n:t"))).toBeNull();
  expect(getComposerEntry("n:t").draft).toBeUndefined();
});
it("credential-shaped sends keep the ordinary draft until parent confirms success", async () => {
  await render(); await fill(secrets[0]); await key("Enter");
  expect(sent).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem(draftStorageKey("n:t"))).toContain(secrets[0]);
  expect(getComposerEntry("n:t").draft?.text).toBe(secrets[0]);
});
