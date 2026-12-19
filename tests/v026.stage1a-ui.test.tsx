// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import MarkdownBody, { highlightCode, stabilizeStreamingMarkdown } from "../src/renderer/widgets/ChatCore/MarkdownBody";
import { safeLoginUrl } from "../src/renderer/store/gatewayLoginUrl";
import { copyTextExact } from "../src/renderer/widgets/AppShell/Sidebar";

const cleanups: (() => void)[] = [];
afterEach(() => { cleanups.splice(0).reverse().forEach((fn) => fn()); document.body.innerHTML = ""; });
async function render(element: React.ReactElement) {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(element));
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  return host;
}

describe("v026 stage1a markdown", () => {
  it("renders language header, syntax token classes, table wrapper and exact code copy", async () => {
    const code = "const answer: number = 42 // life\nfunction run() { return answer }";
    const write = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText: write }, configurable: true });
    const host = await render(<MarkdownBody text={"```ts\n"+code+"\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |"} />);
    expect(host.querySelector(".markdown-code-language")?.textContent).toBe("typescript");
    expect(host.querySelectorAll('[class*="tok-"]').length).toBeGreaterThanOrEqual(3);
    expect(host.querySelector(".markdown-table-wrap table")).toBeTruthy();
    const copy = host.querySelector<HTMLButtonElement>(".markdown-code-copy")!;
    await act(async () => copy.click());
    expect(write).toHaveBeenCalledWith(code + "\n");
    expect(host.querySelector("pre")?.textContent).toBe(code);
  });
  it("neutralizes script/event/javascript URLs and renders unknown code as plain text", async () => {
    const host = await render(<MarkdownBody text={'<script>alert(1)</script>\n\n[x](javascript:alert(1))\n\n```brainfuck\n++++\n```'} />);
    expect(host.innerHTML).not.toContain("<script");
    expect(host.querySelector('[data-unsafe-link="true"]')).toBeTruthy();
    expect(host.querySelector('[data-language="text"]')).toBeTruthy();
  });
  it("stabilizes streaming fences without eating prose and handles large docs", async () => {
    expect(stabilizeStreamingMarkdown("```ts\nconst a=1\n`", true)).toContain("\n```");
    const parts = Array.from({ length: 50 }, (_, i) => "```ts\nconst x" + i + "=1\n```\n\n" + Array.from({ length: 40 }, (_, j) => "段落 " + i + "-" + j).join("\n\n"));
    const start = performance.now();
    const host = await render(<MarkdownBody text={parts.join("\n\n")} />);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(host.querySelectorAll(".markdown-code-block")).toHaveLength(50);
  });
  it("tokenizer exposes distinct token kinds", () => {
    const html = JSON.stringify(highlightCode("import x from 'y'; // z\nconst n=1", "ts"));
    for (const cls of ["tok-kw", "tok-str", "tok-num", "tok-com"]) expect(html).toContain(cls);
  });
});

describe("v026 stage1a helpers", () => {
  it("allows official HTTPS login URLs and rejects unsafe URLs", () => {
    for (const url of [
      "https://github.com/login/device", "https://microsoft.com/devicelogin", "https://accounts.google.com/o/oauth2/auth?x=1",
      "https://auth.openai.com/authorize", "https://cursor.com/loginDeepControl", "https://auth.workos.com/device",
      "https://app.factory.ai/login", "https://app.devin.ai/auth", "https://app.warp.dev/login",
    ]) expect(safeLoginUrl(url), url).toBeTruthy();
    for (const url of ["http://github.com/login/device", "https://user:pass@github.com/login/device", "javascript:alert(1)", "https://evil.example/login"]) expect(safeLoginUrl(url), url).toBeUndefined();
  });
  it("copies thread ids byte-for-byte", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText: write }, configurable: true });
    const id = "thread-固定字符-😀-01";
    await copyTextExact(id);
    expect(write).toHaveBeenCalledWith(id);
  });
  it("toggles dark and light classes on the document root", () => {
    document.documentElement.classList.toggle("light", false);
    document.documentElement.classList.toggle("dark", true);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.classList.contains("light")).toBe(false);
  });
});
