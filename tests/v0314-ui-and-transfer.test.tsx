// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { once } from "node:events";
import { createHash, randomUUID, webcrypto } from "node:crypto";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fixture } from "./kernelFixture";
import { FileSaves } from "../src/main/fileSave";
import { FILE_CHUNK_BYTES } from "../src/shared/fileLinkProtocol";
import type { FileSaveApi } from "../src/shared/contracts/desktopBridge";
import { RemoteKernelClient, RemoteSocketCoordinator } from "../src/shared/remoteClient";
import { EndpointSelector, selectBestEndpoint } from "../src/shared/remoteClient/endpointSelector";
import { readFileBytesParallel, saveProjectFile, type FileTransferDetail } from "../src/renderer/store/fileTransfer";
import { resolveSkillDisplay } from "../src/shared/skillDisplayCatalog";
import { TranscriptItem, type KernelSnapshot } from "../src/shared/protocol";
import { ActiveThreadHeader } from "../src/renderer/widgets/ChatCore/ContextBadge";
import { ThreadImageGalleryTrigger } from "../src/renderer/widgets/ChatCore/ThreadImageGallery";
import { extractThreadImages } from "../src/renderer/widgets/ChatCore/threadImageGallery";
import { SkillsResourceView } from "../src/renderer/features/capabilities/SkillsResourceView";
import { clearResourceStore } from "../src/renderer/store/resourceStore";
import { fileBlobForUrl } from "../src/renderer/store/fileObjectUrl";
import * as wb from "../src/renderer/store/workbenchStore";

const initial = wb.useWorkbench.getState();
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Supply the platform Web Crypto implementation, leaving transfer verification real.
  vi.stubGlobal("crypto", webcrypto);
  (window as unknown as import("happy-dom").Window).happyDOM.settings.fetch.disableSameOriginPolicy = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  localStorage.clear(); clearResourceStore(); wb.useWorkbench.setState(initial, true);
});
afterEach(async () => {
  await act(async () => root.unmount());
  for (const id of [...wb.connections.keys()]) { wb.cancelNodeWaits(id); wb.connections.get(id)!.socket.dispose(); wb.connections.delete(id); }
  host.remove(); document.body.replaceChildren();
  wb.useWorkbench.setState(initial, true); clearResourceStore(); localStorage.clear();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
function temporaryDirectory() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syn-v0314-ui-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function listen(server: http.Server) {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  onTestFinished(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  return `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
}
function diskSink() {
  const dir = temporaryDirectory(), target = path.join(dir, "已复制.zip"), saves = new FileSaves();
  const writes: number[] = [];
  const save: FileSaveApi = {
    begin: (_name, size) => saves.start(314, target, size),
    write: async (id, offset, bytes, digest) => { writes.push(offset); await saves.write(314, id, offset, bytes, digest); },
    finish: id => saves.finish(314, id), cancel: id => saves.cancel(314, id),
  };
  return { dir, target, writes, save };
}

// A real HTTP fault proxy sits outside the real kernel. No resolver, remote client,
// transfer worker, digest verifier or disk sink is mocked.
async function transferSource(options: { legacy?: boolean; retry?: boolean; corrupt?: boolean; rtt?: number; unordered?: boolean } = {}) {
  const token = randomUUID(), f = await fixture({ authToken: token });
  const project = await f.project();
  const bytes = Buffer.alloc(FILE_CHUNK_BYTES * 8 + 137);
  for (let i = 0; i < bytes.length; i++) bytes[i] = ((i >>> 20) * 41 + i * 17 + (i >>> 9)) & 255;
  const relPath = "transfer-source.zip"; fs.writeFileSync(path.join(f.root, relPath), bytes);
  const preview = await f.client.getFilePreview(project.projectId, relPath);
  const attempts = new Map<number, number>(), completed: number[] = [], requests: number[] = [];
  let active = 0, maxActive = 0;
  const proxy = http.createServer(async (req, res) => {
    const url = new URL(req.url!, f.url), raw = url.pathname.endsWith("/files/raw");
    const offset = Number(url.searchParams.get("offset"));
    if (raw) {
      requests.push(offset); attempts.set(offset, (attempts.get(offset) ?? 0) + 1);
      active++; maxActive = Math.max(maxActive, active);
      res.once("close", () => { active--; });
      const index = offset / FILE_CHUNK_BYTES;
      await pause(options.unordered && offset && offset < bytes.length ? [0, 110, 10, 75, 30][index % 5]! : options.rtt ?? 1);
      if (options.retry && offset === 2 * FILE_CHUNK_BYTES && attempts.get(offset) === 1) {
        res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "temporary upstream failure" })); return;
      }
    }
    const upstream = http.get(url, { headers: { ...req.headers, host: new URL(f.url).host, "accept-encoding": "identity" } }, response => {
      const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(Buffer.from(chunk)));
      response.on("error", error => res.destroy(error));
      response.on("end", () => {
        const headers = { ...response.headers }, body = Buffer.concat(chunks);
        if (options.legacy) delete headers["x-syn-transfer-cap"];
        if (options.corrupt && offset === FILE_CHUNK_BYTES && body.length) body[0]! ^= 1;
        if (raw) completed.push(offset);
        res.writeHead(response.statusCode!, headers).end(body);
      });
    });
    upstream.on("error", error => res.destroy(error));
  });
  const baseUrl = await listen(proxy);
  return { bytes, preview, projectId: project.projectId, remote: new RemoteKernelClient(baseUrl, { token }), attempts, completed, requests, get maxActive() { return maxActive; } };
}

describe("v0.3.14 A2 · real HTTP parallel transfer and native offset saves", () => {
  it("negotiates four workers, writes out-of-order offsets exactly, and preserves one-argument progress plus detailed telemetry", async () => {
    const source = await transferSource({ unordered: true }), sink = diskSink();
    const progress = vi.fn<(writtenBytes: number) => void>(), details: FileTransferDetail[] = [];
    const result = await saveProjectFile(source.remote, sink.save, { projectId: source.projectId, preview: source.preview, signal: new AbortController().signal, progress, onProgressDetail: detail => details.push(detail) });
    expect(result).toBe(sink.target);
    expect(source.maxActive).toBe(4);
    expect(source.completed.indexOf(2 * FILE_CHUNK_BYTES)).toBeLessThan(source.completed.indexOf(FILE_CHUNK_BYTES));
    const expectedOffsets = Array.from({ length: Math.ceil(source.bytes.length / FILE_CHUNK_BYTES) }, (_, index) => index * FILE_CHUNK_BYTES);
    expect([...sink.writes].sort((a, b) => a - b)).toEqual(expectedOffsets);
    expect(sink.writes).not.toEqual(expectedOffsets);
    expect(fs.readFileSync(sink.target).equals(source.bytes)).toBe(true);
    expect(sha(fs.readFileSync(sink.target))).toBe(sha(source.bytes));
    expect(fs.readdirSync(sink.dir)).toEqual([path.basename(sink.target)]);
    expect(progress).toHaveBeenCalledTimes(expectedOffsets.length);
    expect(progress.mock.calls.every(call => call.length === 1)).toBe(true);
    expect(progress).toHaveBeenLastCalledWith(source.bytes.length);
    expect(details).toHaveLength(expectedOffsets.length);
    expect(details.every(d => d.concurrency === 4 && d.activeChunks >= 1 && d.activeChunks <= 4 && Number.isFinite(d.bytesPerSecond) && d.bytesPerSecond > 0 && d.retriedChunks === 0 && d.totalBytes === source.bytes.length)).toBe(true);
    expect(details.at(-1)!.writtenBytes).toBe(source.bytes.length);
    expect(source.requests.at(-1)).toBe(source.bytes.length);
  });
  it("retries one transient 503 idempotently without writing its offset twice", async () => {
    const source = await transferSource({ retry: true }), sink = diskSink(), details: FileTransferDetail[] = [];
    await saveProjectFile(source.remote, sink.save, { projectId: source.projectId, preview: source.preview, signal: new AbortController().signal, progress: () => {}, onProgressDetail: d => details.push(d) });
    expect(source.attempts.get(2 * FILE_CHUNK_BYTES)).toBe(2);
    expect(sink.writes.filter(offset => offset === 2 * FILE_CHUNK_BYTES)).toHaveLength(1);
    expect(details.at(-1)!.retriedChunks).toBe(1);
    expect(fs.readFileSync(sink.target).equals(source.bytes)).toBe(true);
    expect(fs.readdirSync(sink.dir)).toEqual([path.basename(sink.target)]);
  });
  it("falls back to serial chunks for an old endpoint without parallel-v1", async () => {
    const source = await transferSource({ legacy: true }), sink = diskSink(), details: FileTransferDetail[] = [];
    await saveProjectFile(source.remote, sink.save, { projectId: source.projectId, preview: source.preview, concurrency: 4, signal: new AbortController().signal, progress: () => {}, onProgressDetail: d => details.push(d) });
    expect(source.maxActive).toBe(1);
    expect(details.every(d => d.concurrency === 1 && d.activeChunks === 1)).toBe(true);
    expect(sink.writes).toEqual([...sink.writes].sort((a, b) => a - b));
    expect(fs.readFileSync(sink.target).equals(source.bytes)).toBe(true);
  });
  it("finishes four-way transfer significantly sooner than concurrency=1 under the same measured RTT", async () => {
    const source = await transferSource({ rtt: 65 });
    const measure = async (concurrency: number) => {
      const start = performance.now();
      const result = await readFileBytesParallel(source.remote, { projectId: source.projectId, preview: source.preview, concurrency });
      expect(sha(result)).toBe(sha(source.bytes));
      return performance.now() - start;
    };
    const serialMs = await measure(1), parallelMs = await measure(4);
    expect(parallelMs, JSON.stringify({ serialMs, parallelMs })).toBeLessThan(serialMs * 0.72);
  });
  it("rejects corrupt bytes using SHA-256 and preserves the old target with no partial file", async () => {
    const source = await transferSource({ corrupt: true }), sink = diskSink();
    fs.writeFileSync(sink.target, "previous-target");
    await expect(saveProjectFile(source.remote, sink.save, { projectId: source.projectId, preview: source.preview, signal: new AbortController().signal, progress: () => {} })).rejects.toThrow(/校验失败/);
    expect(fs.readFileSync(sink.target, "utf8")).toBe("previous-target");
    expect(fs.readdirSync(sink.dir)).toEqual([path.basename(sink.target)]);
  });
});

describe("v0.3.14 A2 · real lightweight multi-endpoint probes", () => {
  it("selects the healthy lower-latency endpoint and falls back to the primary when all probes fail", async () => {
    let healthy = true;
    const paths: string[] = [];
    const endpoint = async (delayMs: number, initiallyHealthy: boolean) => listen(http.createServer(async (req, res) => {
      paths.push(req.url!); await pause(delayMs);
      res.writeHead(healthy && initiallyHealthy ? 200 : 503, { "content-type": "application/json" }).end('{"ok":true}');
    }));
    const slow = await endpoint(110, true), fast = await endpoint(12, true), failed = await endpoint(1, false);
    expect(await selectBestEndpoint([slow, failed, fast], { timeoutMs: 500 })).toBe(fast);
    expect(paths).toEqual(["/api/health", "/api/health", "/api/health"]);
    healthy = false;
    expect(await selectBestEndpoint([slow, failed, fast], { timeoutMs: 500 })).toBe(slow);
    const selector = new EndpointSelector();
    selector.fallback(slow, [fast]);
    const count = paths.length;
    expect(await selector.select(slow, [fast])).toBe(slow);
    expect(paths).toHaveLength(count);
  });
  it("rejects credential-bearing and non-HTTP endpoint addresses before probing", async () => {
    await expect(selectBestEndpoint(["http://primary.invalid", "file:///tmp/invalid"])).rejects.toThrow(/无效/);
    await expect(selectBestEndpoint(["http://user:secret@primary.invalid", "http://alternate.invalid"])).rejects.toThrow(/无效/);
  });
});

async function render(node: ReactNode) { await act(async () => { root.render(node); }); }
async function click(element: Element | null | undefined) {
  expect(element).toBeTruthy(); await act(async () => { (element as HTMLElement).click(); });
}
function button(text: string, parent: ParentNode = document) { return [...parent.querySelectorAll("button")].find(b => b.textContent?.trim() === text); }
async function until<T>(read: () => T, assertion: (value: T) => void) {
  await expect.poll(async () => { await act(async () => { await pause(15); }); try { assertion(read()); return true; } catch { return false; } }).toBe(true);
  assertion(read());
}
async function connectFixture() {
  const token = randomUUID(), f = await fixture({ authToken: token });
  const project = await f.project();
  const thread = await f.client.createThread({ projectId: project.projectId, entryId: "mock" });
  const snapshot: KernelSnapshot = await f.client.snapshot();
  const id = "node-v0314-" + randomUUID();
  const node: wb.NodeView = { config: { nodeId: id, label: "回归内核", baseUrl: f.url, token, isLocal: true }, status: "online", snapshot };
  const socket = new RemoteSocketCoordinator(f.client, { onSnapshot: () => {}, onEvent: () => {}, onStatusChange: () => {} });
  wb.connections.set(id, { client: f.client, socket });
  wb.useWorkbench.setState({ nodes: { [id]: node } });
  return { f, node, thread: snapshot.threads.find(t => t.threadId === thread.threadId)!, id, project };
}

describe("v0.3.14 D1 · F14 image gallery in the real ActiveThreadHeader DOM", () => {
  it("collects attachments, paste, assistant image blocks and Markdown; filters, opens the lightbox and jumps to the original message", async () => {
    const { f, node, thread, id, project } = await connectFixture();
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6wQAAAABJRU5ErkJggg==", "base64");
    for (const name of ["user-upload.png", "assistant-block.png", "assistant-markdown.png"]) fs.writeFileSync(path.join(f.root, name), png);
    const createdAt = new Date().toISOString(), threadId = thread.threadId;
    const items = [
      { type: "user", itemId: "upload-message", text: "上传图片", attachments: [{ relPath: "user-upload.png", name: "用户附件", mimeType: "image/png" }] },
      { type: "user", itemId: "paste-message", text: "粘贴图片", attachments: [{ relPath: "data:image/png;base64," + png.toString("base64"), name: "粘贴图片", mimeType: "image/png" }] },
      { type: "assistant", itemId: "assistant-message", text: "![Markdown 产物](assistant-markdown.png)", contentBlocks: [{ type: "image", attachment: { relPath: "assistant-block.png", mimeType: "image/png", sizeBytes: png.length } }] },
    ].map(item => TranscriptItem.parse({ ...item, createdAt, threadId }));
    const extracted = extractThreadImages(items, { nodeId: id, projectId: project.projectId, threadId });
    expect(extracted).toHaveLength(4);
    expect(extracted.map(image => image.role)).toEqual(["user", "user", "assistant", "assistant"]);
    await render(<ActiveThreadHeader node={node} thread={thread} items={items} livePermissionActive={false} busy={false} running={false} online act={async task => { await task(); }} />);
    const trigger = host.querySelector('[data-testid="thread-image-gallery-trigger"]');
    expect(trigger?.textContent).toContain("4");
    await click(trigger);
    const gallery = () => document.querySelector('[data-testid="thread-image-gallery-modal"]')!;
    expect(gallery()).toBeTruthy(); expect(gallery().querySelectorAll("article")).toHaveLength(4);
    await click(button("我发出的", gallery()));
    expect(gallery().querySelectorAll("article")).toHaveLength(2);
    expect(button("我发出的", gallery())?.getAttribute("aria-pressed")).toBe("true");
    expect(gallery().textContent).toContain("用户附件"); expect(gallery().textContent).toContain("粘贴图片");
    await click(button("助手产出", gallery()));
    expect(gallery().querySelectorAll("article")).toHaveLength(2);
    expect(gallery().textContent).toContain("assistant-block.png"); expect(gallery().textContent).toContain("Markdown 产物");
    await click(button("全部", gallery()));
    expect(gallery().querySelectorAll("article")).toHaveLength(4);
    await click(gallery().querySelector('button[aria-label="查看图片：用户附件"]'));
    const lightbox = () => document.querySelector('[role="dialog"][aria-label="图片灯箱"]');
    expect(lightbox()).toBeTruthy();
    await until(() => lightbox()?.querySelector("img")?.getAttribute("src"), src => expect(src).toMatch(/^blob:/));
    const blob = fileBlobForUrl(lightbox()!.querySelector("img")!.getAttribute("src")!);
    expect(blob).toBeTruthy();
    expect(sha(new Uint8Array(await blob!.arrayBuffer()))).toBe(sha(png));
    await click(lightbox()!.querySelector('[data-testid="lightbox-jump-to-message"]'));
    expect(wb.useWorkbench.getState().pendingTranscriptJump).toMatchObject({ nodeId: id, threadId, itemId: "upload-message", query: "" });
    expect(document.querySelector('[data-testid="thread-image-gallery-modal"]')).toBeNull();
    expect(lightbox()).toBeNull();
    wb.clearPendingTranscriptJump();
    await click(trigger);
    await click(button("助手产出", gallery()));
    await click(button("定位原消息", gallery()));
    expect(wb.useWorkbench.getState().pendingTranscriptJump).toMatchObject({ nodeId: id, threadId, itemId: "assistant-message" });
  });

  it("B-10 & B-5: paginates older history in gallery for long threads and preserves alternateUrls across RemoteKernelClient.withTrace()", async () => {
    const { f, id, project } = await connectFixture();
    const olderPng = path.join(f.root, "early-turn.png");
    fs.writeFileSync(olderPng, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
    const threadId = "t-long-gallery";
    const olderItems: TranscriptItem[] = [
      { itemId: "old-msg-1", threadId, type: "assistant", text: "![早先图片](early-turn.png)", createdAt: new Date(Date.now() - 60_000).toISOString() },
    ];
    const recentItems: TranscriptItem[] = [
      { itemId: "recent-msg-51", threadId, type: "assistant", text: "最新消息无图片", createdAt: new Date().toISOString() },
    ];
    const thread = {
      threadId, projectId: project.projectId, entryId: "agent", title: "长对话画廊",
      originKind: "user" as const, status: "idle" as const, archived: false, queuedCount: 0,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(),
    };
    const origGetDetail = wb.client(id).getThreadDetail.bind(wb.client(id));
    vi.spyOn(wb.client(id), "getThreadDetail").mockImplementation(async (tid, signal, page) => {
      if (tid === threadId && page?.beforeItemId === "recent-msg-51") {
        return { thread, items: olderItems, hasMoreBefore: false, oldestItemId: "old-msg-1", totalItems: 2, pendingApprovals: [], touchedFiles: [] } as never;
      }
      return origGetDetail(tid, signal, page);
    });
    wb.useWorkbench.setState({ selected: { nodeId: id, threadId }, oldestPageCursor: "recent-msg-51" });
    await render(<ThreadImageGalleryTrigger node={wb.useWorkbench.getState().nodes[id]!} thread={thread} items={recentItems} />);
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="thread-image-gallery-trigger"]');
    expect(trigger).toBeTruthy();
    await click(trigger);
    await until(() => document.querySelector('[data-testid="thread-image-gallery-modal"]')?.textContent ?? "",
      text => expect(text).toContain("早先图片"));

    // B-5: RemoteKernelClient with alternateUrls preserves failover through withTrace() against a real kernel.
    const hitOrigins: string[] = [];
    const baseFetch = globalThis.fetch;
    const mockFetch: typeof fetch = async (input, init) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      hitOrigins.push(u.origin + u.pathname);
      if (u.origin === "http://bad.local:18101") throw new TypeError("connect failed");
      return baseFetch(input, init);
    };
    const baseClient = new RemoteKernelClient("http://bad.local:18101", { alternateUrls: [f.url], token: "fixture", fetch: mockFetch });
    const traced = baseClient.withTrace({ runId: "tr-b5" });
    const health = await traced.health();
    expect(health.ok).toBe(true);
    expect(hitOrigins).toContain(new URL("/api/health", f.url).href);
  });
});

describe("v0.3.14 D1 · M3 plain Chinese skill presentation", () => {
  it("resolves Chinese titles and one-sentence descriptions while retaining searchable English identities", () => {
    const display = resolveSkillDisplay({ name: "storage-analyzer", description: "Use when checking disks" });
    expect(display).toMatchObject({ displayName: "分析磁盘占用", summaryZh: "查明空间用在哪里并找出可清理内容。" });
    expect(display.keywords).toContain("storage-analyzer");
    expect(resolveSkillDisplay({ name: "Alias", path: "/skills/storage-analyzer/SKILL.md" })).toEqual(display);
    expect(resolveSkillDisplay({ name: "custom-skill", description: "整理中文报告。触发条件：请勿在卡片中显示这段指令。" }).summaryZh).toBe("整理中文报告。");
  });
  it("loads real disk skills through the kernel and renders Chinese main title, English slug, summary and exact bilingual search results", async () => {
    const { f, id } = await connectFixture();
    for (const [name, description] of [["storage-analyzer", "Inspect storage and disk usage."], ["human-writing", "Improve writing clarity."]]) {
      const dir = path.join(f.root, ".agents/skills", name!); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n通用步骤。\n`);
    }
    await render(<SkillsResourceView nodeId={id} openMachines={() => {}} onUseSkill={() => {}} />);
    const cards = () => [...host.querySelectorAll<HTMLElement>('[data-testid^="skill-card-"]')];
    // [旧预期: Skill 正面卡片露出物理路径 → 新预期: 正面卡片改为展示「项目：<项目名>」不暴露物理路径 → 依据: v0.3.19 L3-04]
    const skillNames = () => cards().map(card => card.querySelector("p.font-mono")?.textContent);
    const projectCards = () => cards().filter(card => card.textContent?.includes("项目："));
    await until(() => projectCards().map(card => card.querySelector("p.font-mono")?.textContent).sort(),
      value => expect(value).toEqual(["human-writing", "storage-analyzer"]));
    const allNames = skillNames();
    expect(projectCards()).toHaveLength(2);
    const storage = projectCards().find(card => card.querySelector("p.font-mono")?.textContent === "storage-analyzer")!;
    expect(storage.querySelector("button")?.textContent?.trim()).toBe("分析磁盘占用");
    expect(storage.querySelector("p.font-mono")?.textContent).toBe("storage-analyzer");
    expect(storage.textContent).toContain("查明空间用在哪里并找出可清理内容。");
    const input = host.querySelector<HTMLInputElement>('input[type="search"], input')!;
    expect(input).toBeTruthy();
    const search = async (query: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    for (const query of ["磁盘占用", "storage-analyzer", "disk"]) {
      await search(query); expect(projectCards()).toHaveLength(1); expect(projectCards()[0]!.textContent).toContain("分析磁盘占用");
    }
    await search("写得自然易读"); expect(projectCards()).toHaveLength(1); expect(projectCards()[0]!.textContent).toContain("human-writing");
    await search("v0314-no-such-skill"); expect(cards()).toHaveLength(0);
    await search(""); expect(skillNames()).toEqual(allNames); expect(projectCards()).toHaveLength(2);
  });
});
