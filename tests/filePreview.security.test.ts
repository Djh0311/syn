import fs from "node:fs";
import path from "node:path";
import { test, expect } from "vitest";
import { fixture } from "./kernelFixture";
import { RemoteHttpError } from "../src/shared/remoteClient";
import { errorLabel } from "../src/renderer/store/workbenchStore";
test("project boundary applies to preview and raw, including symlinked parents", async () => {
  const f = await fixture(),
    cwd = path.join(f.root, "project");
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(f.root, "outside"), "outside");
  fs.symlinkSync(f.root, path.join(cwd, "linkdir"), "dir");
  fs.symlinkSync(path.join(f.root, "outside"), path.join(cwd, "link"));
  const { projectId: id } = await f.client.createProject({ name: "p", cwd });
  for (const file of ["../outside", path.join(f.root, "outside"), "link", "linkdir/outside", "x\0y"]) {
    await expect(f.client.getFilePreview(id, file)).rejects.toMatchObject({ status: 403 });
    await expect(f.client.getFileRaw(id, file)).rejects.toMatchObject({ status: 403 });
  }
  fs.writeFileSync(path.join(cwd, "note.md"), "# hello");
  expect(await f.client.getFilePreview(id, "note.md")).toMatchObject({
    kind: "markdown",
    truncated: false,
    contentText: "# hello",
  });
  const png = Buffer.from([0x89, 80, 78, 71, 13, 10, 26, 10]);
  fs.writeFileSync(path.join(cwd, "a b.png"), png);
  expect(await f.client.getFilePreview(id, "a b.png")).toMatchObject({
    kind: "image",
    downloadUrl: "/api/projects/" + id + "/files/raw?path=a%20b.png",
  });
  expect(Buffer.from((await f.client.getFileRaw(id, "a b.png")).data)).toEqual(png);
});

test("paste upload validates names and decoded size and stores a previewable image", async () => {
  const f = await fixture(), {projectId} = await f.project();
  const upload = (fileName: string, bytes: Buffer) => f.client.uploadAttachment(projectId, {
    fileName, mimeType:"image/png", contentBase64:bytes.toString("base64"),
  });
  const png = Buffer.from("iVBORw0KGgo=", "base64");
  await expect(upload("../x",png)).rejects.toMatchObject({status:403});
  await expect(upload("large.png",Buffer.alloc(10*1024*1024+1))).rejects.toMatchObject({status:413});
  const saved = await upload("截图.png",png);
  expect(saved).toMatchObject({sizeBytes:png.length,mimeType:"image/png"});
  expect(saved.relPath).toMatch(/^\.syn\/attachments\/[\w-]+-截图\.png$/);
  expect(fs.readFileSync(path.join(f.root,saved.relPath))).toEqual(png);
  expect(await f.client.getFilePreview(projectId,saved.relPath)).toMatchObject({kind:"image"});
});

test("Item #6: outside-scope 403 returns FILE_OUTSIDE_SCOPE and never misreports credential expiry, while real 401 still prompts reconnect", async () => {
  const f = await fixture();
  const cwd = path.join(f.root, "sample-app");
  const outsideDir = path.join(f.root, "Desktop", "preview-shots");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "今天 第一版.png"), "outside");
  fs.symlinkSync(outsideDir, path.join(cwd, "escape-link"), "dir");
  const { projectId } = await f.client.createProject({ name: "sample-app", cwd });

  for (const forbidden of [
    "../Desktop/preview-shots/今天 第一版.png",
    path.join(outsideDir, "今天 第一版.png"),
    "escape-link/今天 第一版.png",
  ]) {
    let caught: unknown;
    try {
      await f.client.getFilePreview(projectId, forbidden);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RemoteHttpError);
    const err = caught as RemoteHttpError;
    expect(err.status).toBe(403);
    expect(err.code).toBe("FILE_OUTSIDE_SCOPE");

    const label = errorLabel(err);
    expect(label).not.toContain("连接凭证已失效");
    expect(label).toMatch(/无权预览|项目外/);
  }

  // Real 401 auth expiry MUST still tell user to reconnect credentials
  const auth401 = new RemoteHttpError(401, "Unauthorized");
  expect(errorLabel(auth401)).toContain("连接凭证已失效");
});
