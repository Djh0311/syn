import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { FileSaves, saveFileName } from "../src/main/fileSave";
import { FILE_CHUNK_BYTES, MAX_RAW_PREVIEW_BYTES } from "../src/shared/fileLinkProtocol";
import { saveProjectFile } from "../src/renderer/store/fileTransfer";
import type { FileSaveApi } from "../src/shared/contracts/desktopBridge";
import { fixture } from "./kernelFixture";

const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
function destination() {
  const dir = mkdtempSync(join(tmpdir(), "syn-copy-"));
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
  const target = join(dir, "另一台机器.zip");
  const sink = new FileSaves();
  const save: FileSaveApi = {
    begin: (_name, size) => sink.start(12, target, size),
    write: (...args) => sink.write(12, ...args),
    finish: (id) => sink.finish(12, id),
    cancel: (id) => sink.cancel(12, id),
  };
  return { dir, target, sink, save };
}

it("reads beyond the legacy 32 MiB limit through the kernel and commits only a byte-identical copy", async () => {
  const f = await fixture();
  const { projectId } = await f.project();
  const rel = "样本 数据.zip";
  const source = join(f.root, rel);
  const input = randomBytes(MAX_RAW_PREVIEW_BYTES + 37);
  writeFileSync(source, input);
  const preview = await f.client.getFilePreview(projectId, rel);
  expect(preview.fileVersion).toMatch(/^[a-f0-9]{64}$/);
  await expect(f.client.getFileRaw(projectId, rel)).rejects.toMatchObject({ status: 413 });
  await expect(f.client.getFileChunk(projectId, "../else.zip", preview.fileVersion!, 0)).rejects.toMatchObject({ status: 403 });
  const { target, dir, save } = destination();
  const progress = vi.fn();
  const options = { projectId, preview, signal: new AbortController().signal, progress };
  expect(await saveProjectFile(f.client, save, options)).toBe(target);
  expect(progress).toHaveBeenCalledTimes(33);
  expect(progress).toHaveBeenLastCalledWith(input.length);
  expect(digest(readFileSync(target))).toBe(digest(input));
  expect(digest(readFileSync(source))).toBe(digest(input));
  expect(readdirSync(dir)).toEqual(["另一台机器.zip"]);
}, 30000);

it("protects the previous target through cancellation, offline, source change, disk failure and a competing write", async () => {
  const f = await fixture();
  const { projectId } = await f.project();
  const rel = "样本.zip";
  const source = join(f.root, rel);
  const { target, dir, save } = destination();
  for (const scenario of ["cancel", "offline", "source", "disk", "conflict", "corrupt", "partial"]) {
    writeFileSync(source, randomBytes(FILE_CHUNK_BYTES + 128));
    writeFileSync(target, "original");
    const preview = await f.client.getFilePreview(projectId, rel);
    const controller = new AbortController();
    const progress = () => {
      if (scenario === "cancel") controller.abort();
      if (scenario === "source") writeFileSync(source, randomBytes(preview.sizeBytes));
      if (scenario === "conflict") writeFileSync(target, "edited");
    };
    const remote = {
      getFileRaw: f.client.getFileRaw.bind(f.client),
      getFileChunk: async (...args: Parameters<typeof f.client.getFileChunk>) => {
        if (scenario === "offline" && args[3]) throw new Error("offline");
        const result = await f.client.getFileChunk(...args);
        if (scenario === "corrupt") new Uint8Array(result.data)[0] ^= 1;
        if (scenario === "partial") result.data = result.data.slice(0, -1);
        return result;
      },
    };
    const faulty = { ...save, write: async (...args: Parameters<FileSaveApi["write"]>) => {
      if (scenario === "disk" && args[1]) throw new Error("ENOSPC");
      return save.write(...args);
    }};
    await expect(saveProjectFile(remote, faulty, { projectId, signal: controller.signal, progress, preview }), scenario).rejects.toThrow();
    expect(readFileSync(target, "utf8")).toBe(scenario === "conflict" ? "edited" : "original");
    expect(readdirSync(dir)).toEqual(["另一台机器.zip"]);
  }
  const preview = await f.client.getFilePreview(projectId, rel);
  const options = { projectId, preview, signal: new AbortController().signal, progress: vi.fn() };
  await saveProjectFile(f.client, save, options);
  expect(digest(readFileSync(target))).toBe(digest(readFileSync(source)));
  await saveProjectFile(f.client, save, { ...options, preview: { ...preview, fileVersion: undefined } });
  expect(digest(readFileSync(target))).toBe(digest(readFileSync(source)));
}, 30000);

it("does not request data before the native choice, isolates windows and cleans partial files on close", async () => {
  const { sink, dir, target, save } = destination();
  const remote = { getFileChunk: vi.fn(), getFileRaw: vi.fn() };
  const preview = { relPath: "x.zip", sizeBytes: 0, mimeType: "application/zip", kind: "binary" as const, truncated: false };
  const options = { projectId: "project", preview, progress: vi.fn(), signal: new AbortController().signal };
  expect(await saveProjectFile(remote, { ...save, begin: async () => null }, options)).toBeNull();
  expect(remote.getFileRaw).not.toHaveBeenCalled();
  const id = await sink.start(42, target, 103);
  await expect(sink.write(23, id, 0, randomBytes(3))).rejects.toThrow();
  await sink.write(42, id, 0, randomBytes(3));
  await sink.cancelOwner(42);
  expect(readdirSync(dir)).toEqual([]);
  expect(saveFileName("../Docs/中文.zip")).toEqual("中文.zip");
});
