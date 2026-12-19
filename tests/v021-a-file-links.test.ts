// @vitest-environment happy-dom
import { StrictMode, act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveMessageFiles } from "../src/renderer/widgets/fileLinks";
import MarkdownBody from "../src/renderer/widgets/ChatCore/MarkdownBody";
import * as store from "../src/renderer/store/workbenchStore";

const code = (s: string) => "\x60" + s + "\x60";
const link = (s: string) => "[文件](" + s + ")";
const paths = ["中文/样例.mp4", "src\\a.ts", "C:\\工作\\b.ts", "/project/a.md", "a.ts:13", "a.ts:13:4", "file:///C:/work/sample.ts#L12", "file:///project/RULES.md#L62-L66",
  ...["mov","webm","m4v","png","jpg","jpeg","gif","webp","svg","pdf","txt","json","csv","yaml","yml","tsx","js","jsx","py","html","css","sh","sql","log","jsonl","toml","cjs","mjs"].map(ext => "file." + ext)];
const bad = ["file:///project/a%2Cb.ts","console.log","v0.2.0","1.5s","e.g.","a.b.z","foo()","x=1.ts","../etc/passwd.txt","~/",
  "\\\\host\\s\\a.mp4","https://x/a.mp4","x://node/file.ts","file://remote/x.ts","mailto:x.ts","a)f.ts","a(f.ts","a,f.ts","a;f.ts","a<f.ts","a>f.ts","a|f.ts",
  " a.ts","a.ts ","dir\\..\\a.ts","//host/a.ts","a.exe","a.ts:abc","a".repeat(260)+".ts"].map(code)
  .concat(["console.log","    a.ts","~~~\na.ts\n~~~","\x60\x60\x60\n"+code("a.ts")+"\n\x60\x60\x60","![image](a.ts)",link("https://x/a.ts"),"\\\x60a.ts\\\x60"]);
let root: ReturnType<typeof createRoot>;
let host: HTMLElement;
const resolve = vi.spyOn(store, "resolveProjectFiles");
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
  resolve.mockReset().mockResolvedValue({results:[]});
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });
const render = (text: string, messageId: string, isStreaming = false) => act(async () => root.render(
  h(StrictMode, {}, h(MarkdownBody, { text, messageId, nodeId:"n", projectId:"p", threadId:"t", isStreaming }))));
it("extracts complete inline paths and explicit local Markdown links", async () => {
  for (const [i,path] of paths.entries()) {
    await render(i % 2 ? link(path) : code(path), "positive"+i);
    expect(resolve).toHaveBeenLastCalledWith("n","p",{threadId:"t", candidates:[path]});
  }
});
it("rejects prose, fenced examples, URLs, images and invalid path shapes", async () => {
  for (const [i, text] of bad.entries()) await render(text, "negative"+i);
  expect(resolve).not.toHaveBeenCalled();
});
it("caps each final message at 80 distinct candidates", async () => {
  const files = Array.from({length:84}, (_,i) => i+".ts");
  await render([files[0], ...files].map(code).join(" "), "cap");
  expect(resolve).toHaveBeenCalledExactlyOnceWith("n","p",{threadId:"t",candidates:files.slice(0,80)});
});
it.each(["a.ts", "file:///project/a.ts#L12"])("opens verified Markdown link %s after streaming and reuses the batch on remount", async candidate => {
  const match = (relPath:string) => ({relPath,absPath:"/project/"+relPath});
  resolve.mockResolvedValue({results:[
    {candidate,status:"resolved",matches:[match("a.ts")]},
    {candidate:"b.ts",status:"ambiguous",matches:[match("one/b.ts"),match("two/b.ts")]},
    {candidate:"c.ts",status:"outside",matches:[]}, {candidate:"d.ts",status:"missing",matches:[]},
  ]});
  const text = [link(candidate),code("b.ts"),code("c.ts"),link("d.ts")].join(" ");
  await render(text, "stream-" + candidate, true);
  expect(resolve).not.toHaveBeenCalled();
  await render(text, "stream-" + candidate);
  const buttons = () => [...host.querySelectorAll("button")];
  expect(buttons().map(b=>b.textContent)).toEqual(["文件","b.ts","重试"]);
  expect(host.querySelector('[title="项目外文件，不提供预览"]')?.textContent).toBe("c.ts");
  expect(host.querySelector("select")).toBeNull();
  await act(async () => buttons()[0].click());
  expect(store.useWorkbench.getState().pendingFilePreview).toMatchObject({nodeId:"n",projectId:"p",threadId:"t",relPath:"a.ts"});
  await act(async () => buttons()[1].click());
  const menuItems = () => [...document.body.querySelectorAll('[role="menuitem"]')];
  expect(menuItems().map(b=>b.textContent)).toContain("two/b.ts");
  await act(async () => (menuItems().at(-1) as HTMLElement).click());
  expect(store.useWorkbench.getState().pendingFilePreview?.relPath).toBe("two/b.ts");
  await act(async () => root.render(null));
  await render(text, "stream-" + candidate);
  expect(resolve).toHaveBeenCalledTimes(2);
});

it("scopes cached results to the node, project, thread and message", async () => {
  for (const [nodeId, projectId, threadId, messageId] of [
    ["a","p","t","m"], ["b","p","t","m"], ["a","q","t","m"], ["a","p","u","m"], ["a","p","t","x"],
  ]) {
    await act(async () => root.render(h(MarkdownBody, {text:code("same.ts"),nodeId,projectId,threadId,messageId})));
    expect(resolve).toHaveBeenLastCalledWith(nodeId,projectId,{threadId,candidates:["same.ts"]});
  }
  expect(resolve).toHaveBeenCalledTimes(5);
});

it("A-14 decodes Markdown destinations once and preserves literal inline code", async () => {
  await render([link("demo%20clip.mp4"),code("demo%20clip.mp4"),link("%ZZ.ts"),link("%2e%2e/a.ts")].join(" "), "decode");
  expect(resolve).toHaveBeenCalledExactlyOnceWith("n","p",{threadId:"t",candidates:["demo clip.mp4","demo%20clip.mp4"]});
});

it("A-13 retries a failed batch on remount", async () => {
  resolve.mockRejectedValueOnce(Error("offline"));
  await render(code("a.ts"), "retry");
  expect(resolve).toHaveBeenCalledTimes(1);
  await act(async () => root.render(null));
  resolve.mockResolvedValueOnce({results:[{candidate:"a.ts",status:"resolved",matches:[{relPath:"a.ts",absPath:"/p/a.ts"}]}]});
  await render(code("a.ts"), "retry");
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(host.querySelector("button")?.textContent).toBe("a.ts");
  await act(async () => root.render(null));
  await render(code("a.ts"), "retry");
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(host.querySelector("button")?.textContent).toBe("a.ts");
});

it("A-13 retains the newest 500 message batches", async () => {
  const read = (i: number) => resolveMessageFiles("n","p","bounded",String(i),["a.ts"]);
  for (let i = 0; i <= 500; i++) await read(i);
  await read(1);
  expect(resolve).toHaveBeenCalledTimes(501);
  await read(0);
  expect(resolve).toHaveBeenCalledTimes(502);
});

it("preserves the GFM footnotes section as streaming ends", async () => {
  const text = "A reference[^note].\n\n[^note]: Footnote content.";
  await render(text, "footnotes", true);
  const section = host.querySelector("section[data-footnotes].footnotes");
  expect(section?.querySelector("ol li")?.textContent).toContain("Footnote content.");
  await render(text, "footnotes");
  expect(host.querySelector("section[data-footnotes].footnotes")).toBe(section);
});

it("preserves the selected text node beside a file as streaming ends", async () => {
  document.body.appendChild(host);
  try {
    const text = "selected words "+code("a.ts");
    await render(text,"selection-finish",true);
    const node = host.querySelector("p")!.firstChild!;
    const range = document.createRange();
    range.setStart(node,0); range.setEnd(node,8);
    const selection = window.getSelection()!;
    selection.removeAllRanges(); selection.addRange(range);
    expect(node.isConnected).toBe(true);
    expect(resolve).not.toHaveBeenCalled();
    await render(text,"selection-finish");
    expect(node.isConnected).toBe(true);
    expect(selection.anchorNode?.isConnected).toBe(true);
    expect(host.querySelector("p")!.firstChild).toBe(node);
  } finally { window.getSelection()?.removeAllRanges(); host.remove(); }
});

it("retries a just-created file immediately and preserves the line number", async () => {
  const candidate = "src/刚创建.ts?v=3#L4";
  resolve.mockResolvedValueOnce({results:[{candidate,status:"missing",matches:[]}]})
    .mockResolvedValueOnce({results:[{candidate,status:"resolved",line:4,matches:[{relPath:"src/刚创建.ts",absPath:"/p/src/刚创建.ts"}]}]});
  await render(candidate,"missing-ttl");
  const retry = host.querySelector("button");
  expect(retry?.textContent).toBe("重试");
  await act(async()=>retry!.click());
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(host.querySelector("button")?.textContent).toBe(candidate);
  await act(async()=>host.querySelector("button")!.click());
  expect(store.useWorkbench.getState().pendingFilePreview).toMatchObject({nodeId:"n",threadId:"t",relPath:"src/刚创建.ts",line:4});
});

it("finds plain filenames, quoted and Windows paths with spaces, links and inline archives", async () => {
  const candidates = ["a.ts","dist/数据.zip","C:\\My Files\\录音.wav","报告.pdf","src/x.ts:2:5","记录.docx"];
  await render('a.ts，dist/数据.zip “C:\\My Files\\录音.wav” 报告.pdf src/x.ts:2:5 '+code("记录.docx")+" https://example.com/skip.ts console.log","plain-files");
  expect(resolve).toHaveBeenCalledWith("n","p",{threadId:"t",candidates});
});

it("binds directory-above headings to bare filenames below for both project subdirs and outside dirs", async () => {
  const inProject = [
    "目录：`assets/v2/`",
    "1. 01-feed-battle.png",
    "2. 02-build-slots.png",
  ].join("\n");
  await render(inProject, "dir-above-in-project");
  const inProjectCalls = resolve.mock.calls.at(-1)?.[2]?.candidates ?? [];
  expect(inProjectCalls).toContain("assets/v2/01-feed-battle.png");
  expect(inProjectCalls).toContain("assets/v2/02-build-slots.png");
  expect(inProjectCalls).not.toContain("01-feed-battle.png");
  expect(inProjectCalls).not.toContain("02-build-slots.png");

  const outsideDir = [
    "目录：`/Users/demo/Desktop/战斗爽预览图/`",
    "1. 01-feed-battle.png",
    "2. 02-build-slots.png",
  ].join("\n");
  await render(outsideDir, "dir-above-outside");
  const outsideCalls = resolve.mock.calls.at(-1)?.[2]?.candidates ?? [];
  expect(outsideCalls).toContain("/Users/demo/Desktop/战斗爽预览图/01-feed-battle.png");
  expect(outsideCalls).toContain("/Users/demo/Desktop/战斗爽预览图/02-build-slots.png");
  expect(outsideCalls).not.toContain("01-feed-battle.png");
  expect(outsideCalls).not.toContain("02-build-slots.png");

  const mac = "/Users/demo/Desktop/AI电商带货_011-020_原片与字幕版";
  await render([
    "- **Mac 目录**：" + code(mac + "/"),
    "- **命名排布**：每款商品按 " + code("01原片") + "、" + code("02有字幕版") + " 相邻排列。",
    "  - " + code("011_示例_01原片.mp4") + "（4.0M） / " + code("_02有字幕版.mp4") + "（8.6M）",
    "  - " + code("012_测试_01原片.mp4") + "（7.5M） / " + code("_02有字幕版.mp4") + "（21M）",
  ].join("\n"), "mac-dir-video-list");
  expect(resolve.mock.calls.at(-1)?.[2]?.candidates).toEqual([
    mac + "/011_示例_01原片.mp4", mac + "/011_示例_02有字幕版.mp4",
    mac + "/012_测试_01原片.mp4", mac + "/012_测试_02有字幕版.mp4",
  ]);

  await render([
    "- **Mac 目录**：" + code(mac + "/"),
    "  - " + code("011_示例_01原片.mp4"),
    "  - " + code("_02有字幕版.mp4"),
    "- **目录**：" + code("other/"),
    "  - " + code("同名.mp4"),
  ].join("\n"), "mac-dir-separate-rows");
  const separate = resolve.mock.calls.at(-1)?.[2]?.candidates;
  expect(separate).not.toContain(mac + "/011_示例_02有字幕版.mp4");
  expect(separate).toContain("other/同名.mp4");
  expect(separate).not.toContain(mac + "/同名.mp4");
});

it("extracts unquoted Chinese/space paths, unencoded space Markdown images, and parenthesized inline filenames", async () => {
  const text = [
    "相对路径：output/今天 第一版.png",
    "绝对路径：/Users/demo/ai workspace/sample-app/报告 初稿.pdf",
    "![设计稿](output/今天 第一版.png)",
    "附件 " + code("截图 (1).png") + " 与非文件调用 " + code("foo()"),
  ].join("\n");
  await render(text, "spaces-chinese-parens");
  const candidates = resolve.mock.calls.at(-1)?.[2]?.candidates ?? [];
  expect(candidates).toContain("output/今天 第一版.png");
  expect(candidates).toContain("/Users/demo/ai workspace/sample-app/报告 初稿.pdf");
  expect(candidates).toContain("截图 (1).png");
  expect(candidates).not.toContain("第一版.png");
  expect(candidates).not.toContain("初稿.pdf");
  expect(candidates).not.toContain("foo()");
});

it("Astra 6.1: extracts single-segment dir + filename, dir + spaced filename, and double-space unquoted paths", async () => {
  const singleDir = [
    "目录：output/",
    "1. 报表.pdf",
  ].join("\n");
  await render(singleDir, "astra-61-single-dir");
  const c1 = resolve.mock.calls.at(-1)?.[2]?.candidates ?? [];
  expect(c1).toContain("output/报表.pdf");
  expect(c1).not.toContain("报表.pdf");

  const dirWithSpacedFile = [
    "目录：assets/v2/",
    "1. 今天 第一版.png",
  ].join("\n");
  await render(dirWithSpacedFile, "astra-61-dir-spaced-file");
  const c2 = resolve.mock.calls.at(-1)?.[2]?.candidates ?? [];
  expect(c2).toContain("assets/v2/今天 第一版.png");
  expect(c2).not.toContain("第一版.png");
  expect(c2).not.toContain("今天 第一版.png");

  const doubleSpacePath = "请打开 output/今天  第一版.png 核对细节";
  await render(doubleSpacePath, "astra-61-double-space");
  const c3 = resolve.mock.calls.at(-1)?.[2]?.candidates ?? [];
  expect(c3).toContain("output/今天  第一版.png");
  expect(c3).not.toContain("第一版.png");
});

it("Astra R2 #11: extracts 5 spaced-path shapes without tail fragments and isolates multi-directory context within one paragraph", async () => {
  // 1. Spaced paths with connectors ("的", "and"), trailing sentence period, leading dir space, and 4+ spaces rejection
  const spacedText = [
    "路径1：output/今天 的 第一版.png",
    "路径2：output/Salt and Pepper.png",
    "路径3：output/今天 第一版.png.",
    "路径4：My Images/文件.png",
    "过长空白拒绝：output/今天    第一版.png",
  ].join("\n");
  await render(spacedText, "astra-r2-11-spaced");
  const cSpaced = resolve.mock.calls.at(-1)?.[2]?.candidates ?? [];
  expect(cSpaced).toContain("output/今天 的 第一版.png");
  expect(cSpaced).toContain("output/Salt and Pepper.png");
  expect(cSpaced).toContain("output/今天 第一版.png");
  expect(cSpaced).toContain("My Images/文件.png");
  // Must NEVER emit trailing fragments or accept 4+ space path
  expect(cSpaced).not.toContain("第一版.png");
  expect(cSpaced).not.toContain("Pepper.png");
  expect(cSpaced).not.toContain("文件.png");
  expect(cSpaced).not.toContain("output/今天    第一版.png");

  // 2. Multi-directory inside ONE Markdown paragraph (no blank line) — image variant
  const multiDirImages = [
    "目录：a/",
    "![图1](同名.png)",
    "目录：b/",
    "![图2](同名.png)",
  ].join("\n");
  await render(multiDirImages, "astra-r2-11-multidir-img");
  const cMultiImg = resolve.mock.calls.at(-1)?.[2]?.candidates ?? [];
  expect(cMultiImg).toContain("a/同名.png");
  expect(cMultiImg).toContain("b/同名.png");
  expect(cMultiImg).not.toContain("同名.png");

  // 3. Multi-directory inside ONE Markdown paragraph (no blank line) — inline code variant
  const multiDirCode = [
    "目录：a/",
    code("同名.png"),
    "目录：b/",
    code("同名.png"),
  ].join("\n");
  await render(multiDirCode, "astra-r2-11-multidir-code");
  const cMultiCode = resolve.mock.calls.at(-1)?.[2]?.candidates ?? [];
  expect(cMultiCode).toContain("a/同名.png");
  expect(cMultiCode).toContain("b/同名.png");
  expect(cMultiCode).not.toContain("同名.png");
});

it("distinguishes the 4 deterministic file error states in MarkdownBody (missing_original, node_offline, ambiguous_location, preview_forbidden)", async () => {
  const initial = store.useWorkbench.getState();
  try {
    // 1. missing_original + ambiguous_location + preview_forbidden
    store.useWorkbench.setState({
      nodes: {
        n: {
          config: { nodeId: "n", label: "Demo Mac", baseUrl: "http://127.0.0.1:18940", token: "t", isLocal: false },
          status: "online",
          snapshot: {
            machine: { machineId: "m-demo", displayName: "Demo Mac", hostname: "demo-mac", osKind: "mac" },
            projects: [{ projectId: "p", name: "sample-app", cwd: "/Users/demo/ai workspace/sample-app" }],
            threads: [{ threadId: "t", projectId: "p", title: "T" }],
            touchedFilesByThread: {},
          },
        } as unknown as store.NodeView,
      },
    });
    resolve.mockResolvedValueOnce({
      results: [
        { candidate: "docs/已移走.md", status: "missing", matches: [] },
        {
          candidate: "dup.png",
          status: "ambiguous",
          matches: [
            { relPath: "assets/v1/dup.png", absPath: "/Users/demo/ai workspace/sample-app/assets/v1/dup.png" },
            { relPath: "assets/v2/dup.png", absPath: "/Users/demo/ai workspace/sample-app/assets/v2/dup.png" },
          ],
        },
        { candidate: "/Users/demo/Desktop/preview-shots/01.png", status: "outside", matches: [] },
      ],
    });
    await render(
      [code("docs/已移走.md"), code("dup.png"), code("/Users/demo/Desktop/preview-shots/01.png")].join(" "),
      "four-error-states-online",
    );
    expect(host.textContent).toMatch(/原件已移走|未找到/);
    expect(host.textContent).toMatch(/位置不明确|多个同名/);
    expect(host.textContent).toMatch(/当前无权预览|项目外/);
    expect(host.textContent).not.toContain("连接凭证已失效");
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("重试"))).toBe(true);

    // 2. node_offline
    store.useWorkbench.setState({
      nodes: {
        "n-off": {
          config: { nodeId: "n-off", label: "Offline WSL", baseUrl: "http://127.0.0.1:18941", token: "t", isLocal: false },
          status: "offline",
          snapshot: {
            machine: { machineId: "m-off", displayName: "Offline WSL", hostname: "win-wsl", osKind: "wsl" },
            projects: [{ projectId: "p", name: "sample-app", cwd: "/home/demo/sample-app" }],
            threads: [{ threadId: "t", projectId: "p", title: "T" }],
            touchedFilesByThread: {},
          },
        } as unknown as store.NodeView,
      },
    });
    resolve.mockRejectedValueOnce(new Error("offline"));
    await act(async () =>
      root.render(
        h(StrictMode, {}, h(MarkdownBody, { text: code("docs/方案.md"), messageId: "four-error-states-offline", nodeId: "n-off", projectId: "p", threadId: "t" })),
      ),
    );
    expect(host.textContent).toMatch(/来源设备离线|设备离线/);
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("重试"))).toBe(true);
  } finally {
    store.useWorkbench.setState(initial, true);
  }
});
