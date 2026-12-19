// @vitest-environment happy-dom
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHtmlPreviewHandler } from "../src/kernel/htmlPreview";
import type { KernelContext } from "../src/kernel/modules/context";
import { FileActions } from "../src/renderer/widgets/FileActions";
import { FileDrawer } from "../src/renderer/widgets/FileDrawer";
import MarkdownBody from "../src/renderer/widgets/ChatCore/MarkdownBody";
import { resolveMessageFiles } from "../src/renderer/widgets/fileLinks";
import * as store from "../src/renderer/store/workbenchStore";
import { RemoteHttpError, RemoteKernelClient } from "../src/shared/remoteClient";
import { fixture } from "./kernelFixture";

(window as unknown as import("happy-dom").Window).happyDOM.settings.fetch.disableSameOriginPolicy = true;

const cleanupCallbacks: Array<() => void> = [];
afterAll(() => {
  while (cleanupCallbacks.length) cleanupCallbacks.pop()!();
});

async function makeIsolatedKernel() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v031-html-"));
  const dataDir = path.join(dir, "data");
  const kbDir = path.join(dir, "kb");
  fs.mkdirSync(kbDir, { recursive: true });
  for (const [key, value] of Object.entries({
    HOME: dir,
    SYN_V2_DATA_DIR: dataDir,
    SYN_V2_KB_DIR: kbDir,
    SYN_OWN_GATEWAY_URL: "http://127.0.0.1:9",
    SYN_OWN_MCP_URL: "http://127.0.0.1:9",
    SYN_GATEWAY_BACKEND: "own",
    SYN_V2_DISABLE_AUTO_MAGPIE: "1",
    SYN_V2_DISABLE_AUTO_PROBE: "1",
    SYN_V2_DISABLE_DEFAULT_MCP: "1",
  })) {
    vi.stubEnv(key, value);
  }
  const authToken = randomUUID();
  cleanupCallbacks.push(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const kernel = await fixture({ dataDir, authToken, kbDir });
  return {
    dir,
    kbDir,
    kernel,
    authToken,
    headers: {
      Authorization: `Bearer ${authToken}`,
      "Content-Type": "application/json",
    },
  };
}

describe("v0.3.1 W-2: controlled HTML preview endpoint, cross-machine links & FileDrawer reveal", () => {
  let host: HTMLElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("requires a path choice for duplicate HTML names even in the fallback link", async () => {
    const { HtmlHrefLink } = await import("../src/renderer/widgets/ChatCore/markdown/markdownMedia");
    const { MessageContext } = await import("../src/renderer/widgets/ChatCore/markdown/markdownContext");
    const client = await import("../src/renderer/store/apiClient");
    const mint = vi.spyOn(client, "mintNodeHtmlPreview").mockRejectedValue(new Error("isolated"));
    vi.spyOn(toast, "error").mockImplementation(() => "test");
    vi.spyOn(store, "resolveProjectFiles").mockResolvedValue({ results: [{
      candidate: "index.html", status: "ambiguous", matches: [
        { relPath: "a/index.html", absPath: "/project/a/index.html" },
        { relPath: "b/index.html", absPath: "/project/b/index.html" },
      ],
    }] });
    store.useWorkbench.setState({ nodes: { n: {
      config: { nodeId: "n", label: "WSL", baseUrl: "http://isolated.invalid", token: "", isLocal: false }, status: "online",
    } } });
    await act(async () => root.render(h(MessageContext.Provider, { value: { nodeId: "n", projectId: "p", threadId: "t" } },
      h(HtmlHrefLink, { href: "index.html" }, "报告"))));
    await act(async () => host.querySelector("button")!.click());
    expect(mint).not.toHaveBeenCalled();
    const links = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(links.map(l => l.textContent)).toEqual(["a/index.html", "b/index.html"]);
    await act(async () => links[1].click());
    expect(mint).toHaveBeenCalledTimes(1);
    expect(mint).toHaveBeenCalledWith("n", expect.objectContaining({ projectId: "p", threadId: "t", relPath: "b/index.html" }));
  });

  it("describes the actual file action to retry after loss of the source machine", async () => {
    const origDesktop = window.synDesktop;
    const report = vi.spyOn(toast, "error").mockReturnValue(0);
    const copy = vi.spyOn(store, "saveFileToDesktop");
    try {
      window.synDesktop = { platform: "darwin", fileSave: {} } as unknown as typeof origDesktop;
      await act(async () => root.render(h(FileActions, {
        nodeId: "n", projectId: "p", online: true,
        preview: { relPath: "工时.zip", kind: "binary", sizeBytes: 4096, mimeType: "application/zip", truncated: false },
      })));
      const btn = () => [...host.querySelectorAll("button")].find(b => b.textContent === "复制到这台 Mac")!;
      for (const [error, expected] of [
        [new RemoteHttpError(502, "fetch failed"), "连接中断，来源机器恢复后请重新复制"],
        [Object.assign(new RemoteHttpError(502, "内核连接失败 (UND_ERR_SOCKET): terminated"),
          { code: "UND_ERR_SOCKET" }), "连接中断，来源机器恢复后请重新复制"],
        [new RemoteHttpError(403, "Forbidden"), "没有读取该文件的权限"],
        [new RemoteHttpError(409, "来源文件已变化，请重新打开后复制"), "来源文件已变化，请重新打开后复制"],
        [new Error("ENOSPC"), "目标磁盘空间不足"],
        [new Error("EPERM"), "没有写入权限"],
      ] as const) {
        copy.mockRejectedValueOnce(error);
        await act(async () => btn().click());
        expect(report).toHaveBeenLastCalledWith(expected);
        expect(btn().disabled).toBe(false);
      }
    } finally {
      copy.mockRestore();
      report.mockRestore();
      window.synDesktop = origDesktop;
    }
  });

  it("1. mints ephemeral tokens for whitelisted project/worktree/KB HTML files, serves subresources, and blocks traversal/symlinks/non-html", async () => {
    const { dir, kbDir, kernel, headers } = await makeIsolatedKernel();
    const projDir = path.join(dir, "proj");
    const reportsDir = path.join(projDir, "reports");
    const assetsDir = path.join(reportsDir, "assets");
    const outsideDir = path.join(dir, "outside");
    const unregDir = path.join(dir, "unregistered");
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(unregDir, { recursive: true });

    const htmlBody = "<!doctype html><html><head><link rel='stylesheet' href='style.css'></head><body><h1>Report</h1></body></html>";
    fs.writeFileSync(path.join(reportsDir, "index.html"), htmlBody, "utf8");
    fs.writeFileSync(path.join(reportsDir, "legacy.htm"), "<html><body>HTM</body></html>", "utf8");
    fs.writeFileSync(path.join(reportsDir, "style.css"), "body { color: #111; }", "utf8");
    fs.writeFileSync(path.join(assetsDir, "app.js"), "console.log('ok');", "utf8");
    fs.writeFileSync(path.join(assetsDir, "logo.svg"), "<svg></svg>", "utf8");
    fs.writeFileSync(path.join(projDir, "secret.ts"), "export const s = 1;", "utf8");
    fs.writeFileSync(path.join(projDir, "note.md"), "# Note", "utf8");
    fs.writeFileSync(path.join(reportsDir, ".env"), "SECRET=1", "utf8");
    fs.writeFileSync(path.join(outsideDir, "evil.html"), "<html>evil</html>", "utf8");
    fs.writeFileSync(path.join(outsideDir, "evil.css"), "body{}", "utf8");
    fs.writeFileSync(path.join(unregDir, "page.html"), "<html>unreg</html>", "utf8");
    fs.symlinkSync(path.join(outsideDir, "evil.html"), path.join(projDir, "link.html"));
    fs.symlinkSync(outsideDir, path.join(projDir, "linkdir"), "dir");
    fs.symlinkSync(path.join(outsideDir, "evil.css"), path.join(reportsDir, "escape.css"));

    fs.mkdirSync(path.join(kbDir, "仪表盘"), { recursive: true });
    fs.mkdirSync(path.join(kbDir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(kbDir, "仪表盘", "工作总览.html"), "<html><body>KB Dashboard</body></html>", "utf8");
    fs.writeFileSync(path.join(kbDir, ".git", "hidden.html"), "<html>hidden</html>", "utf8");

    const { projectId } = await kernel.client.createProject({ name: "p", cwd: projDir });

    // Unauthenticated mint is rejected
    const unauth = await fetch(`${kernel.url}/api/preview-html/mint`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId, relPath: "reports/index.html" }),
    });
    expect(unauth.status).toBe(401);

    // Valid project .html mint & unauthenticated browser GET + static subresources
    const mintRes = await fetch(`${kernel.url}/api/preview-html/mint`, {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId, relPath: "reports/index.html" }),
    });
    expect(mintRes.status).toBe(200);
    const minted = (await mintRes.json()) as { token: string; path: string; expiresAt: number; fileName: string };
    expect(minted.token).toMatch(/^[0-9a-f]{48}$/);
    expect(minted.path).toBe(`/api/preview-html/${minted.token}/`);
    expect(minted.fileName).toBe("index.html");
    expect(minted.expiresAt).toBeGreaterThan(Date.now());

    // A system browser on another machine has the short-lived link but no desktop credentials.
    const browser = (resource: string, site = "none", method = "GET", origin?: string, checkBody?: (body: string) => void) =>
      new Promise<number | undefined>((resolve, reject) => {
        const request = http.request(new URL(resource, kernel.url), {
          method,
          headers: { host: "qa-node:18941", "sec-fetch-site": site, ...(origin ? { origin } : {}) },
        }, (response) => {
          let body = "";
          response.setEncoding("utf8").on("data", (s) => { body += s; });
          response.on("end", () => {
            try { checkBody?.(body); resolve(response.statusCode); }
            catch (error) { reject(error); }
          });
        });
        request.on("error", reject);
        request.end();
      });
    expect(await browser(minted.path)).toBe(200);
    expect(await browser(minted.path + "style.css?v=2", "same-origin")).toBe(200);
    expect(await browser(minted.path + "assets/logo.svg", "same-origin", "HEAD", "http://qa-node:18941")).toBe(200);
    expect(await browser(minted.path, "cross-site")).toBe(403);
    expect(await browser(minted.path, "same-origin", "GET", "http://other.invalid")).toBe(403);
    expect(await browser(minted.path, "none", "POST")).toBe(403);
    expect(await browser("/api/preview-html/mint", "none", "POST")).toBe(403);
    expect(await browser("/api/projects")).toBe(403);
    expect(await browser("/api/preview-html/" + "0".repeat(48) + "/", "none", "GET", undefined,
      (text) => expect(text).toMatch(/expired preview token/))).toBe(403);
    expect(await browser(minted.path + "assets/app.js", "same-origin", "GET", "https://qa-node:18941")).toBe(200);

    // Non-trailing-slash URL redirects (302) to canonical trailing-slash path so relative links keep token
    const noSlashGet = await fetch(`${kernel.url}/api/preview-html/${minted.token}`, { redirect: "manual" });
    expect(noSlashGet.status).toBe(302);
    expect(noSlashGet.headers.get("location")).toBe(`/api/preview-html/${minted.token}/`);

    // GET without Bearer token succeeds with security headers
    const htmlGet = await fetch(`${kernel.url}${minted.path}`);
    expect(htmlGet.status).toBe(200);
    expect(htmlGet.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(htmlGet.headers.get("x-content-type-options")).toBe("nosniff");
    expect(htmlGet.headers.get("referrer-policy")).toBe("no-referrer");
    expect(htmlGet.headers.get("cache-control")).toBe("no-store");
    expect(await htmlGet.text()).toBe(htmlBody);

    // Trailing slash serves HTML, and RFC 3986 relative subresources resolve under /api/preview-html/:token/
    const browserBaseUrl = new URL(minted.path, kernel.url);
    const slashGet = await fetch(browserBaseUrl.href);
    expect(slashGet.status).toBe(200);
    expect(await slashGet.text()).toBe(htmlBody);

    const resolvedCssUrl = new URL("style.css", browserBaseUrl);
    expect(resolvedCssUrl.pathname).toBe(`${minted.path}style.css`);
    const resolvedCssGet = await fetch(resolvedCssUrl.href);
    expect(resolvedCssGet.status).toBe(200);
    expect(await resolvedCssGet.text()).toBe("body { color: #111; }");

    const resolvedSvgUrl = new URL("./assets/logo.svg", browserBaseUrl);
    expect(resolvedSvgUrl.pathname).toBe(`${minted.path}assets/logo.svg`);
    expect((await fetch(resolvedSvgUrl.href)).status).toBe(200);

    // Subresources in same directory / subdirectory work
    const cssGet = await fetch(`${kernel.url}${minted.path}style.css`);
    expect(cssGet.status).toBe(200);
    expect(cssGet.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(cssGet.headers.get("x-content-type-options")).toBe("nosniff");
    expect(cssGet.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await cssGet.text()).toBe("body { color: #111; }");

    // A player must be able to seek without reopening the entire page.
    for (const [name, mime] of [["clip.webm", "video/webm"], ["track.wav", "audio/wav"]]) {
      const backing = path.join(reportsDir, name);
      fs.writeFileSync(backing, "0123456789");
      const asset = new URL(name, browserBaseUrl);
      const chunk = await fetch(asset, { headers: { Range: "bytes=4-8" } });
      expect(chunk.status).toBe(206);
      expect(chunk.headers.get("content-type")).toBe(mime);
      expect(chunk.headers.get("referrer-policy")).toBe("no-referrer");
      expect(chunk.headers.get("content-range")).toBe("bytes 4-8/10");
      expect(await chunk.text()).toBe("45678");
      const head = await fetch(asset, { method: "HEAD" });
      expect(head.headers.get("accept-ranges")).toBe("bytes");
      expect(await head.text()).toBe("");
      const invalid = await fetch(asset, { headers: { Range: "bytes=20-" } });
      expect(invalid.status).toBe(416);
      fs.truncateSync(backing, 34 * 1024 * 1024);
      const tail = await fetch(asset, { headers: { Range: "bytes=-8" } });
      expect(tail.status).toBe(206);
      expect((await tail.arrayBuffer()).byteLength).toBe(8);
    }

    const jsGet = await fetch(`${kernel.url}${minted.path}assets/app.js`);
    expect(jsGet.status).toBe(200);
    expect(jsGet.headers.get("content-type")).toBe("application/javascript; charset=utf-8");

    const svgGet = await fetch(`${kernel.url}${minted.path}assets/logo.svg`);
    expect(svgGet.status).toBe(200);
    expect(svgGet.headers.get("content-type")).toBe("image/svg+xml");

    // Subresource security guards: .., encoded .., symlink escape, dotfiles, unsupported ext
    for (const badSub of ["../secret.ts", "%2e%2e/secret.ts", "escape.css", ".env"]) {
      const r = await fetch(`${kernel.url}${minted.path}${badSub}`);
      expect(r.status).toBe(403);
    }

    // Valid .htm file
    const htmMint = await fetch(`${kernel.url}/api/preview-html/mint`, {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId, relPath: "reports/legacy.htm" }),
    });
    expect(htmMint.status).toBe(200);
    const htmData = (await htmMint.json()) as { path: string };
    expect(await (await fetch(`${kernel.url}${htmData.path}`)).text()).toBe("<html><body>HTM</body></html>");

    // KB mint via kbRelPath and absPath
    const kbMint = await fetch(`${kernel.url}/api/preview-html/mint`, {
      method: "POST",
      headers,
      body: JSON.stringify({ kbRelPath: "仪表盘/工作总览.html" }),
    });
    expect(kbMint.status).toBe(200);
    const kbData = (await kbMint.json()) as { path: string };
    expect(await (await fetch(`${kernel.url}${kbData.path}`)).text()).toBe("<html><body>KB Dashboard</body></html>");

    const kbAbsMint = await fetch(`${kernel.url}/api/preview-html/mint`, {
      method: "POST",
      headers,
      body: JSON.stringify({ absPath: path.join(kbDir, "仪表盘", "工作总览.html") }),
    });
    expect(kbAbsMint.status).toBe(200);

    // Project absPath mint
    const projAbsMint = await fetch(`${kernel.url}/api/preview-html/mint`, {
      method: "POST",
      headers,
      body: JSON.stringify({ absPath: path.join(reportsDir, "index.html") }),
    });
    expect(projAbsMint.status).toBe(200);

    // Security rejections on mint
    for (const badBody of [
      { projectId, relPath: "../outside/evil.html" },
      { projectId, relPath: "link.html" },
      { projectId, relPath: "linkdir/evil.html" },
      { projectId, relPath: "linkdir/missing.html" },
      { projectId, relPath: "secret.ts" },
      { projectId, relPath: "note.md" },
      { projectId, relPath: "x\0y.html" },
      { absPath: path.join(outsideDir, "evil.html") },
      { absPath: path.join(unregDir, "page.html") },
      { absPath: path.join(projDir, "link.html") },
      { absPath: path.join(projDir, "secret.ts") },
      { kbRelPath: ".git/hidden.html" },
      { kbRelPath: "../outside/evil.html" },
    ]) {
      const r = await fetch(`${kernel.url}/api/preview-html/mint`, {
        method: "POST",
        headers,
        body: JSON.stringify(badBody),
      });
      expect(r.status).toBe(403);
    }

    // Missing HTML inside registered project returns 404
    const missingRes = await fetch(`${kernel.url}/api/preview-html/mint`, {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId, relPath: "reports/missing.html" }),
    });
    expect(missingRes.status).toBe(404);

    // Invalid token rejected
    expect((await fetch(`${kernel.url}/api/preview-html/${"0".repeat(48)}`)).status).toBe(403);
    expect((await fetch(`${kernel.url}/api/preview-html/not-a-valid-token`)).status).toBe(403);
  });

  it("2. enforces token TTL expiry and bounded Map eviction", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v031-ttl-"));
    cleanupCallbacks.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const proj = path.join(dir, "proj");
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, "a.html"), "<h1>A</h1>", "utf8");
    fs.writeFileSync(path.join(proj, "b.html"), "<h1>B</h1>", "utf8");
    fs.writeFileSync(path.join(proj, "c.html"), "<h1>C</h1>", "utf8");

    let fakeNow = 10_000;
    const fakeCtx = {
      closing: false,
      dir,
      machine: { machineId: "m1" },
      config: { authStore: { authenticate: (t: string) => (t === "valid" ? { tokenId: "t1", caller: "desktop" } : null) } },
      db: {
        project: () => ({ projectId: "p1", cwd: proj, machineId: "m1", isSystem: false }),
        projects: () => [{ projectId: "p1", cwd: proj, machineId: "m1", isSystem: false }],
        threads: () => [],
      },
      engine: { meta: { read: () => ({ threads: {} }), requireReadable: () => ({ threads: {} }) } },
    } as unknown as KernelContext;

    const handler = createHtmlPreviewHandler(fakeCtx, {
      ttlMs: 500,
      maxTokens: 2,
      now: () => fakeNow,
    });

    const invoke = async (method: string, url: string, body?: unknown, auth = "Bearer valid") => {
      let status = 200;
      let ended = false;
      const resHeaders: Record<string, string | number> = {};
      let resBody = "";
      const fakeReq = {
        method,
        url,
        headers: auth ? { authorization: auth } : {},
        async *[Symbol.asyncIterator]() {
          if (body !== undefined) yield Buffer.from(JSON.stringify(body));
        },
      } as unknown as http.IncomingMessage;
      const fakeRes = {
        get writableEnded() {
          return ended;
        },
        setHeader(k: string, v: string) {
          resHeaders[k.toLowerCase()] = v;
        },
        writeHead(s: number, h?: Record<string, string | number>) {
          status = s;
          if (h) Object.assign(resHeaders, h);
          return this;
        },
        end(chunk?: Buffer | string) {
          ended = true;
          if (chunk) resBody = chunk.toString();
        },
      } as unknown as http.ServerResponse;
      const result = await handler.tryHandle(fakeReq, fakeRes);
      return { status, resHeaders, resBody, result };
    };

    const m1 = (await invoke("POST", "/api/preview-html/mint", { projectId: "p1", relPath: "a.html" })).result as { token: string };
    const m2 = (await invoke("POST", "/api/preview-html/mint", { projectId: "p1", relPath: "b.html" })).result as { token: string };
    expect(handler.tokenCount()).toBe(2);

    // Minting 3rd evicts 1st because maxTokens = 2
    const m3 = (await invoke("POST", "/api/preview-html/mint", { projectId: "p1", relPath: "c.html" })).result as { token: string };
    expect(handler.tokenCount()).toBe(2);
    await expect(invoke("GET", `/api/preview-html/${m1.token}`, undefined, "")).rejects.toMatchObject({ status: 403 });

    // 2nd is valid before expiry (non-slash redirects 302; trailing slash serves 200)
    const redir2 = await invoke("GET", `/api/preview-html/${m2.token}`, undefined, "");
    expect(redir2.status).toBe(302);
    expect(redir2.resHeaders["location"]).toBe(`/api/preview-html/${m2.token}/`);
    const ok2 = await invoke("GET", `/api/preview-html/${m2.token}/`, undefined, "");
    expect(ok2.status).toBe(200);
    expect(ok2.resBody).toBe("<h1>B</h1>");

    // Advance past TTL -> 2nd & 3rd expire
    fakeNow += 600;
    await expect(invoke("GET", `/api/preview-html/${m2.token}`, undefined, "")).rejects.toMatchObject({ status: 403 });
    await expect(invoke("GET", `/api/preview-html/${m3.token}`, undefined, "")).rejects.toMatchObject({ status: 403 });
    handler.dispose();
  });

  it("3. opens .html/.htm links in real browser across Windows local, Mac local & Mac->WSL remote nodes while keeping non-html links unchanged", async () => {
    const initial = store.useWorkbench.getState();
    const origDesktop = window.synDesktop;
    const openExternal = vi.fn().mockResolvedValue(undefined);
    window.synDesktop = { platform: "darwin", openExternal } as unknown as typeof origDesktop;

    const remoteWslNode = {
      config: { nodeId: "wsl-remote", baseUrl: "http://10.8.0.5:18940", token: "wsl-secret", isLocal: false },
      status: "online",
      snapshot: {
        machine: { machineId: "wsl-remote", displayName: "WSL", hostname: "win", osKind: "wsl", wslDistro: "Ubuntu" },
        projects: [{ projectId: "p1", name: "proj", cwd: "/home/wsl/proj" }],
        threads: [{ threadId: "t1", projectId: "p1", title: "T1" }],
        touchedFilesByThread: {},
      },
    } as unknown as store.NodeView;
    store.useWorkbench.setState({ nodes: { "wsl-remote": remoteWslNode }, pendingFilePreview: undefined });

    const resolveSpy = vi.spyOn(store, "resolveProjectFiles").mockResolvedValue({
      results: [
        { candidate: "reports/index.html", status: "resolved", matches: [{ relPath: "reports/index.html", absPath: "/home/wsl/proj/reports/index.html" }] },
        { candidate: "reports/legacy.htm", status: "resolved", matches: [{ relPath: "reports/legacy.htm", absPath: "/home/wsl/proj/reports/legacy.htm" }] },
        { candidate: "/kb/仪表盘/工作总览.html", status: "outside", matches: [] },
        { candidate: "src/app.ts", status: "resolved", matches: [{ relPath: "src/app.ts", absPath: "/home/wsl/proj/src/app.ts" }] },
      ],
    });
    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = input instanceof Request ? input.url : String(input);
      const auth = input instanceof Request ? input.headers.get("authorization") : new Headers(init?.headers).get("authorization");
      expect(reqUrl).toBe("http://10.8.0.5:18940/api/preview-html/mint");
      expect(auth).toBe("Bearer wsl-secret");
      const token = "a".repeat(48);
      return new Response(
        JSON.stringify({ token, path: `/api/preview-html/${token}`, expiresAt: Date.now() + 60_000, fileName: "report.html" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      await act(async () =>
        root.render(
          h(MarkdownBody, {
            text: "[HTML报告](reports/index.html) [HTM页面](reports/legacy.htm) [KB仪表盘](/kb/仪表盘/工作总览.html) [源码](src/app.ts)",
            messageId: "m-html-1",
            nodeId: "wsl-remote",
            projectId: "p1",
            threadId: "t1",
          }),
        ),
      );
      expect(resolveSpy).toHaveBeenCalled();

      const btns = [...host.querySelectorAll("button")];
      expect(btns.map((b) => b.textContent)).toEqual(["HTML报告", "HTM页面", "KB仪表盘", "源码"]);

      // 1) Project .html link mints against remote WSL baseUrl and opens in system browser
      await act(async () => btns[0].click());
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
        projectId: "p1",
        relPath: "reports/index.html",
        threadId: "t1",
      });
      expect(openExternal).toHaveBeenLastCalledWith(`http://10.8.0.5:18940/api/preview-html/${"a".repeat(48)}/`);

      // 2) .htm link resolves and opens in browser
      await act(async () => btns[1].click());
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({
        projectId: "p1",
        relPath: "reports/legacy.htm",
      });

      // 3) Absolute KB .html link mints with absPath against remote WSL node
      await act(async () => btns[2].click());
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toMatchObject({
        absPath: "/kb/仪表盘/工作总览.html",
      });

      // 4) Non-html link still opens FileDrawer preview without calling mint or openExternal
      await act(async () => btns[3].click());
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(openExternal).toHaveBeenCalledTimes(3);
      expect(store.useWorkbench.getState().pendingFilePreview).toMatchObject({
        nodeId: "wsl-remote",
        projectId: "p1",
        relPath: "src/app.ts",
      });

      // 5) Non-desktop environment falls back to window.open(..., "_blank", "noopener,noreferrer")
      window.synDesktop = undefined;
      const winOpen = vi.fn().mockReturnValue(null);
      vi.stubGlobal("open", winOpen);
      await act(async () => btns[0].click());
      expect(winOpen).toHaveBeenCalledWith(
        `http://10.8.0.5:18940/api/preview-html/${"a".repeat(48)}/`,
        "_blank",
        "noopener,noreferrer",
      );

      // 6) Graceful degradation when node returns 404 Not found (old kernel): opens source in FileDrawer
      window.synDesktop = { platform: "win32", openExternal } as unknown as typeof origDesktop;
      const infoSpy = vi.spyOn(toast, "info").mockImplementation(() => "");
      vi.spyOn(RemoteKernelClient.prototype, "request").mockRejectedValueOnce(
        Object.assign(new RemoteHttpError(404, "Not found"), { status: 404, detail: "Not found" }),
      );
      await act(async () => btns[0].click());
      expect(store.useWorkbench.getState().pendingFilePreview).toMatchObject({
        nodeId: "wsl-remote",
        projectId: "p1",
        relPath: "reports/index.html",
      });
      expect(infoSpy).toHaveBeenCalled();
    } finally {
      store.useWorkbench.setState(initial, true);
      window.synDesktop = origDesktop;
    }
  });

  it("4. FileDrawer top bar shows '在文件夹中打开' (local WSL->Win & remote locate and separate copy) and '在浏览器打开' for .html/.htm", async () => {
    const initial = store.useWorkbench.getState();
    const origDesktop = window.synDesktop;
    const origClipboard = navigator.clipboard;
    const showItemInFolder = vi.fn().mockResolvedValue(undefined);
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const toastSuccess = vi.spyOn(toast, "success").mockImplementation(() => "");

    const localWslNode = {
      config: { nodeId: "wsl-local", baseUrl: "http://127.0.0.1:18940", token: "tok-local", isLocal: true },
      status: "online",
      snapshot: {
        machine: { machineId: "wsl-local", displayName: "WSL", hostname: "win", osKind: "wsl", wslDistro: "Ubuntu" },
        projects: [{ projectId: "p1", name: "proj", cwd: "/home/user/proj" }],
        threads: [{ threadId: "t1", projectId: "p1", title: "T1" }],
        touchedFilesByThread: {},
      },
    } as unknown as store.NodeView;

    const remoteWslNode = {
      config: { nodeId: "wsl-remote", baseUrl: "http://192.168.50.9:18940", token: "tok-remote", isLocal: false },
      status: "online",
      snapshot: {
        machine: { machineId: "wsl-remote", displayName: "WSL", hostname: "win", osKind: "wsl", wslDistro: "Ubuntu" },
        projects: [{ projectId: "p1", name: "proj", cwd: "/home/user/proj" }],
        threads: [{ threadId: "t1", projectId: "p1", title: "T1" }],
        touchedFilesByThread: {},
      },
    } as unknown as store.NodeView;

    vi.spyOn(store, "loadProjectFiles").mockImplementation(async (_id, _project, dir = "") => ({
      dir, entries: dir === "reports"
        ? [{name:"view.htm", relPath:"reports/view.htm", isDir:false}]
        : [{name:"reports", relPath:"reports", isDir:true}],
    }));
    const previewSpy = vi.spyOn(store, "loadFilePreview");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () =>
        new Response(
          JSON.stringify({
            token: "b".repeat(48),
            path: `/api/preview-html/${"b".repeat(48)}`,
            expiresAt: Date.now() + 60_000,
            fileName: "report.html",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    try {
      // Case A: Local Windows + WSL previewing .html -> top bar has both reveal & open-browser
      window.synDesktop = { platform: "win32", showItemInFolder, openExternal } as unknown as typeof origDesktop;
      previewSpy.mockResolvedValue({
        relPath: "reports/report.html",
        absPath: "/home/user/proj/reports/report.html",
        kind: "text",
        mimeType: "text/html",
        sizeBytes: 50,
        truncated: false,
        contentText: "<h1>hi</h1>",
      });
      store.useWorkbench.setState({
        nodes: { "wsl-local": localWslNode, "wsl-remote": remoteWslNode },
        pendingFilePreview: { seq: 1, nodeId: "wsl-local", projectId: "p1", threadId: "t1", relPath: "reports/report.html" },
      });

      await act(async () => root.render(h(FileDrawer, { node: localWslNode, previewProjectId: "p1" })));

      const revealBtn = host.querySelector<HTMLButtonElement>('[data-testid="file-drawer-reveal-folder"]')!;
      const browserBtn = host.querySelector<HTMLButtonElement>('[data-testid="file-drawer-open-browser"]')!;
      expect(revealBtn).toBeTruthy();
      expect(browserBtn).toBeTruthy();

      await act(async () => revealBtn.click());
      expect(showItemInFolder).toHaveBeenCalledWith("\\\\wsl.localhost\\Ubuntu\\home\\user\\proj\\reports\\report.html");

      await act(async () => browserBtn.click());
      expect(openExternal).toHaveBeenCalledWith(`http://127.0.0.1:18940/api/preview-html/${"b".repeat(48)}/`);

      // Case B: Non-HTML file hides '在浏览器打开' button
      previewSpy.mockResolvedValue({
        relPath: "src/index.ts",
        absPath: "/home/user/proj/src/index.ts",
        kind: "text",
        mimeType: "text/plain",
        sizeBytes: 20,
        truncated: false,
        contentText: "export const x = 1;",
      });
      await act(async () => store.openFilePreview({ nodeId: "wsl-local", projectId: "p1", threadId: "t1", relPath: "src/index.ts" }));
      expect(host.querySelector('[data-testid="file-drawer-reveal-folder"]')).toBeTruthy();
      expect(host.querySelector('[data-testid="file-drawer-open-browser"]')).toBeNull();

      // Case C: Remote node (Mac previewing WSL .htm) -> locates source separately from copying path and opening in browser
      window.synDesktop = { platform: "darwin", showItemInFolder, openExternal } as unknown as typeof origDesktop;
      previewSpy.mockResolvedValue({
        relPath: "reports/view.htm",
        absPath: "/home/user/proj/reports/view.htm",
        kind: "text",
        mimeType: "text/html",
        sizeBytes: 30,
        truncated: false,
        contentText: "<h1>htm</h1>",
      });
      store.useWorkbench.setState({
        pendingFilePreview: { seq: 2, nodeId: "wsl-remote", projectId: "p1", threadId: "t1", relPath: "reports/view.htm" },
      });
      await act(async () => root.render(h(FileDrawer, { node: remoteWslNode, previewProjectId: "p1" })));

      const remoteRevealBtn = host.querySelector<HTMLButtonElement>('[data-testid="file-drawer-reveal-folder"]')!;
      const remoteBrowserBtn = host.querySelector<HTMLButtonElement>('[data-testid="file-drawer-open-browser"]')!;
      expect(remoteRevealBtn).toBeTruthy();
      expect(remoteBrowserBtn).toBeTruthy();

      openExternal.mockClear();
      await act(async () => remoteBrowserBtn.click());
      expect(openExternal).toHaveBeenCalledExactlyOnceWith(`http://192.168.50.9:18940/api/preview-html/${"b".repeat(48)}/`);
      const copy = host.querySelector<HTMLButtonElement>('[data-testid="file-copy-path"]')!;
      expect(copy.textContent).toBe("复制源路径");
      await act(async () => copy.click());
      expect(writeText).toHaveBeenCalledWith("/home/user/proj/reports/view.htm");
      expect(toastSuccess).toHaveBeenCalledWith("已复制路径");
      writeText.mockClear();
      expect(remoteRevealBtn.textContent).toContain("在 Syn 定位");
      await act(async () => remoteRevealBtn.click());
      expect(writeText).not.toHaveBeenCalled();
      expect(host.querySelector('[data-project-file="reports/view.htm"][aria-current="true"]')).toBeTruthy();
    } finally {
      store.useWorkbench.setState(initial, true);
      window.synDesktop = origDesktop;
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
    }
  });
});

// Keep resolveMessageFiles referenced to avoid unused import lint if needed
void resolveMessageFiles;
