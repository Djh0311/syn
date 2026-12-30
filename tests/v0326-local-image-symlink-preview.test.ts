import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  ExtendedFilePreviewResponse,
  FILE_ERROR_CODES,
  ResolveFilesResponse,
} from "../src/shared/fileLinkProtocol";
import {
  resolveLocalNodeFileCandidates,
  resolveNodeFileCandidates,
  userRoots,
} from "../src/kernel/nodeFileLocator";
import { fixture } from "./kernelFixture";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function outsideTmpDir(prefix = "syn-v0326-"): string {
  const dir = fs.mkdtempSync(path.join("/var/tmp", prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixedTmpDir(prefix = "syn-v0326-fixed-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function putFile(file: string, content: string | Buffer): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function makePngBytes(): Buffer {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
}

function makeJpegBytes(): Buffer {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    0x01, 0x01, 0x00, 0x48, 0x00, 0x48, 0x00, 0x00, 0xff, 0xd9,
  ]);
}

function makeGifBytes(): Buffer {
  return Buffer.from(
    "47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b",
    "hex",
  );
}

function makeWebpBytes(): Buffer {
  return Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=", "base64");
}

function makeBmpBytes(): Buffer {
  // Valid 1x1 24-bit BMP (14-byte BITMAPFILEHEADER + 40-byte BITMAPINFOHEADER + 4-byte padded pixel row = 58 bytes)
  const buf = Buffer.alloc(58, 0);
  buf[0] = 0x42; // 'B'
  buf[1] = 0x4d; // 'M'
  buf.writeUInt32LE(58, 2); // file size
  buf.writeUInt32LE(54, 10); // pixel data offset
  buf.writeUInt32LE(40, 14); // DIB header size (BITMAPINFOHEADER)
  buf.writeInt32LE(1, 18); // width
  buf.writeInt32LE(1, 22); // height
  buf.writeUInt16LE(1, 26); // planes
  buf.writeUInt16LE(24, 28); // bits per pixel
  buf.writeUInt32LE(4, 34); // image size
  buf[54] = 0x10;
  buf[55] = 0x20;
  buf[56] = 0x30;
  return buf;
}

function makeIcoBytes(): Buffer {
  // Valid 1-entry ICO header (6 bytes) + 16-byte ICONDIRENTRY + 4-byte payload = 26 bytes
  const buf = Buffer.alloc(26, 0);
  buf.writeUInt16LE(0, 0); // reserved
  buf.writeUInt16LE(1, 2); // type: ICO
  buf.writeUInt16LE(1, 4); // count: 1
  buf[6] = 1; // width
  buf[7] = 1; // height
  buf.writeUInt32LE(4, 14); // bytesInRes
  buf.writeUInt32LE(22, 18); // imageOffset
  buf.writeUInt32LE(0xdeadbeef, 22);
  return buf;
}

function makeAvifBytes(): Buffer {
  // Minimal valid ISO-BMFF ftyp box with major brand 'avif' (24 bytes)
  const buf = Buffer.alloc(24, 0);
  buf.writeUInt32BE(24, 0); // box size
  buf.write("ftyp", 4, "ascii");
  buf.write("avif", 8, "ascii");
  buf.writeUInt32BE(0, 12); // minor version
  buf.write("mif1", 16, "ascii");
  buf.write("miaf", 20, "ascii");
  return buf;
}

async function isolatedKernel(extra: Parameters<typeof fixture>[0] = {}) {
  const token = extra.authToken ?? randomUUID();
  const f = await fixture({ ...extra, authToken: token });
  const req = (
    route: string,
    opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const auth = opts.token === "" ? undefined : (opts.token ?? token);
    const headers: Record<string, string> = {
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.headers ?? {}),
    };
    return fetch(f.url + route, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
  };
  return { f, token, req };
}

async function assertFullImagePipelineOk(
  req: Awaited<ReturnType<typeof isolatedKernel>>["req"],
  targetPath: string,
  expectedBytes: Buffer,
  label: string,
) {
  const resolveRes = await req("/api/fs/files/resolve", { body: { candidates: [targetPath] } });
  expect(resolveRes.status, `${label} resolve HTTP`).toBe(200);
  const resolved = ResolveFilesResponse.parse(await resolveRes.json());
  expect(resolved.results[0]?.status, `${label} resolve status`).toBe("resolved");
  expect(resolved.results[0]?.matches[0]?.scope, `${label} scope`).toBe("user_root");

  const previewRes = await req(
    "/api/fs/files/preview?" + new URLSearchParams({ scope: "user_root", path: targetPath }),
  );
  expect(previewRes.status, `${label} preview HTTP`).toBe(200);
  const preview = ExtendedFilePreviewResponse.parse(await previewRes.json());
  expect(preview.kind, `${label} preview kind`).toBe("image");
  expect(preview.sizeBytes, `${label} preview size`).toBe(expectedBytes.length);
  expect(preview.fileVersion, `${label} preview fileVersion`).toBeTruthy();

  const rawRes = await req(
    "/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: targetPath }),
  );
  expect(rawRes.status, `${label} raw HTTP`).toBe(200);
  const rawBuf = Buffer.from(await rawRes.arrayBuffer());
  expect(rawBuf.equals(expectedBytes), `${label} raw exact bytes`).toBe(true);
  const fileVersion = rawRes.headers.get("x-syn-file-version") ?? preview.fileVersion!;
  expect(fileVersion, `${label} x-syn-file-version`).toBeTruthy();

  const chunkRes = await req(
    "/api/fs/files/raw?" +
      new URLSearchParams({
        scope: "user_root",
        path: targetPath,
        offset: "0",
        version: fileVersion,
      }),
  );
  expect(chunkRes.status, `${label} chunk HTTP`).toBe(200);
  const chunkBuf = Buffer.from(await chunkRes.arrayBuffer());
  expect(chunkBuf.equals(expectedBytes), `${label} chunk exact bytes`).toBe(true);
}

async function assertRejected403(
  req: Awaited<ReturnType<typeof isolatedKernel>>["req"],
  targetPath: string,
  label: string,
  expectSensitiveCode = true,
) {
  const resolveRes = await req("/api/fs/files/resolve", { body: { candidates: [targetPath] } });
  expect(resolveRes.status, `${label} resolve HTTP`).toBe(200);
  const resolved = ResolveFilesResponse.parse(await resolveRes.json());
  expect(resolved.results[0]?.status, `${label} resolve status`).toBe("outside");
  if (expectSensitiveCode) {
    expect(resolved.results[0]?.errorCode, `${label} errorCode`).toBe(FILE_ERROR_CODES.SENSITIVE_PATH);
  }

  const previewRes = await req(
    "/api/fs/files/preview?" + new URLSearchParams({ scope: "user_root", path: targetPath }),
  );
  expect(previewRes.status, `${label} preview 403`).toBe(403);

  const rawRes = await req(
    "/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: targetPath }),
  );
  expect(rawRes.status, `${label} raw 403`).toBe(403);

  const chunkRes = await req(
    "/api/fs/files/raw?" +
      new URLSearchParams({
        scope: "user_root",
        path: targetPath,
        offset: "0",
        version: "fake",
      }),
  );
  expect(chunkRes.status, `${label} chunk 403`).toBe(403);
}

describe("v0.3.26 local raster image preview through symlinked parent directories & security floor", () => {
  it("allows all 7 raster formats across multi-layer WSL (.config/magpie) & Mac (.poracode) parent symlinks end-to-end", async () => {
    const base = outsideTmpDir("syn-v0326-multilayer-");
    const realBase = fs.realpathSync(base);
    for (const root of userRoots()) {
      expect(realBase.startsWith(root + path.sep) || realBase === root).toBe(false);
    }

    // 1. Simulate WSL multi-layer parent symlink:
    //    <base>/wsl-home/.local/state/lenny/agy-cli-homes/acct/.gemini
    //      -> <base>/wsl-home/.config/magpie/profile-link
    //      -> <base>/wsl-real-store/magpie/gemini
    const wslRealBrain = path.join(base, "wsl-real-store", "magpie", "gemini", "antigravity-cli", "brain", "conv-wsl");
    fs.mkdirSync(wslRealBrain, { recursive: true });
    const wslMidDir = path.join(base, "wsl-home", ".config", "magpie");
    fs.mkdirSync(wslMidDir, { recursive: true });
    const wslMidLink = path.join(wslMidDir, "profile-link");
    fs.symlinkSync(path.join(base, "wsl-real-store", "magpie", "gemini"), wslMidLink);
    const wslProfileParent = path.join(base, "wsl-home", ".local", "state", "lenny", "agy-cli-homes", "acct");
    fs.mkdirSync(wslProfileParent, { recursive: true });
    fs.symlinkSync(wslMidLink, path.join(wslProfileParent, ".gemini"));

    // 2. Simulate Mac multi-layer parent symlink:
    //    <base>/mac-home/.gemini -> <base>/mac-home/.poracode/active-gemini -> <base>/mac-store/gemini
    const macRealBrain = path.join(base, "mac-store", "gemini", "antigravity-cli", "brain", "conv-mac");
    fs.mkdirSync(macRealBrain, { recursive: true });
    const macPoracode = path.join(base, "mac-home", ".poracode");
    fs.mkdirSync(macPoracode, { recursive: true });
    const macMidLink = path.join(macPoracode, "active-gemini");
    fs.symlinkSync(path.join(base, "mac-store", "gemini"), macMidLink);
    fs.symlinkSync(macMidLink, path.join(base, "mac-home", ".gemini"));

    const formats: Array<{ ext: string; bytes: Buffer }> = [
      { ext: "jpg", bytes: makeJpegBytes() },
      { ext: "png", bytes: makePngBytes() },
      { ext: "gif", bytes: makeGifBytes() },
      { ext: "webp", bytes: makeWebpBytes() },
      { ext: "bmp", bytes: makeBmpBytes() },
      { ext: "ico", bytes: makeIcoBytes() },
      { ext: "avif", bytes: makeAvifBytes() },
    ];

    const { req } = await isolatedKernel();

    for (const { ext, bytes } of formats) {
      const filename = `sample.${ext}`;
      putFile(path.join(wslRealBrain, filename), bytes);
      const wslSymlinkPath = path.join(wslProfileParent, ".gemini", "antigravity-cli", "brain", "conv-wsl", filename);
      await assertFullImagePipelineOk(req, wslSymlinkPath, bytes, `WSL ${ext}`);
    }

    const macJpg = makeJpegBytes();
    putFile(path.join(macRealBrain, "mac_shot.jpg"), macJpg);
    const macSymlinkPath = path.join(base, "mac-home", ".gemini", "antigravity-cli", "brain", "conv-mac", "mac_shot.jpg");
    await assertFullImagePipelineOk(req, macSymlinkPath, macJpg, "Mac .poracode jpg");
  });

  it("handles Chinese characters, spaces, and URL-encoded file:/// URIs under symlinked parent directories", async () => {
    const base = outsideTmpDir("syn-v0326-i18n-");
    const realDir = path.join(base, "真实存储 目录", "产品 设计稿");
    const png = makePngBytes();
    putFile(path.join(realDir, "最终 方案 预览图.png"), png);

    const symlinkParent = path.join(base, "软链 入口");
    fs.symlinkSync(path.join(base, "真实存储 目录"), symlinkParent);

    const rawPath = path.join(symlinkParent, "产品 设计稿", "最终 方案 预览图.png");
    const fileUri = pathToFileURL(rawPath).href;
    expect(fileUri).toMatch(/^file:\/\/\//);
    expect(fileUri).toContain("%20");

    const { req } = await isolatedKernel();
    await assertFullImagePipelineOk(req, rawPath, png, "Chinese+space raw path");
    await assertFullImagePipelineOk(req, fileUri, png, "Chinese+space file:/// URI");
  });

  it("permits valid raster images under a symlinked subdir of fixed user root (os.tmpdir), while rejecting .txt and fake .png with 403", async () => {
    const externalDir = outsideTmpDir("syn-v0326-ext-target-");
    const png = makePngBytes();
    putFile(path.join(externalDir, "genuine.png"), png);
    putFile(path.join(externalDir, "notes.txt"), "plain secret text inside external dir");
    putFile(path.join(externalDir, "fake.png"), "this is plain text pretending to be png");

    const fixedBase = fixedTmpDir("syn-v0326-fixed-root-");
    const symlinkSubdir = path.join(fixedBase, "linked-images");
    fs.symlinkSync(externalDir, symlinkSubdir);

    const { req } = await isolatedKernel();
    await assertFullImagePipelineOk(req, path.join(symlinkSubdir, "genuine.png"), png, "fixed user_root symlink valid png");
    await assertRejected403(req, path.join(symlinkSubdir, "notes.txt"), "fixed user_root symlink .txt", true);
    await assertRejected403(req, path.join(symlinkSubdir, "fake.png"), "fixed user_root symlink fake.png", true);
  });

  it("enforces hard security floor (403 / FILE_SENSITIVE_PATH) on sensitive zones, leaf symlinks, fake magic, svg/txt, and hardlinks", async () => {
    const base = outsideTmpDir("syn-v0326-sec-");
    const png = makePngBytes();

    // 1. Symlink parent dir pointing to .ssh containing id_rsa AND a real PNG
    const sshDir = path.join(base, ".ssh");
    const sshKey = putFile(path.join(sshDir, "id_rsa"), "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET\n");
    putFile(path.join(sshDir, "avatar.png"), png);
    const symlinkToSsh = path.join(base, "innocent-link");
    fs.symlinkSync(sshDir, symlinkToSsh);

    // 2. Non-sensitive symlink parent dir containing fake.png, vector.svg, readme.txt, leaf symlink, and hardlink
    const normalRealDir = path.join(base, "real-assets");
    fs.mkdirSync(normalRealDir, { recursive: true });
    putFile(path.join(normalRealDir, "fake.png"), "not a real png header at all");
    putFile(path.join(normalRealDir, "vector.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    putFile(path.join(normalRealDir, "readme.txt"), "hello world");

    const leafSymlinkToSshKey = path.join(normalRealDir, "link.png");
    fs.symlinkSync(sshKey, leafSymlinkToSshKey);

    const hardlinkToSshKey = path.join(normalRealDir, "hardlink.png");
    fs.linkSync(sshKey, hardlinkToSshKey);

    const normalSymlinkParent = path.join(base, "symlink-assets");
    fs.symlinkSync(normalRealDir, normalSymlinkParent);

    const { f, req } = await isolatedKernel();

    // 3. Genuine PNG inside <dataDir>/secrets/secret.png
    const secretPng = putFile(path.join(f.dataDir, "secrets", "secret.png"), png);

    // Verify all 7 negative cases return 403 / outside
    await assertRejected403(req, path.join(symlinkToSsh, "id_rsa"), "symlink parent -> .ssh/id_rsa", true);
    await assertRejected403(req, path.join(symlinkToSsh, "avatar.png"), "symlink parent -> .ssh/avatar.png", true);
    await assertRejected403(req, path.join(normalSymlinkParent, "link.png"), "leaf symlink -> .ssh/id_rsa", true);
    await assertRejected403(req, secretPng, "<dataDir>/secrets/secret.png", true);
    await assertRejected403(req, path.join(normalSymlinkParent, "fake.png"), "fake.png under symlink parent", true);
    await assertRejected403(req, path.join(normalSymlinkParent, "vector.svg"), ".svg under symlink parent", false);
    await assertRejected403(req, path.join(normalSymlinkParent, "readme.txt"), ".txt under symlink parent", false);
    await assertRejected403(req, path.join(normalSymlinkParent, "hardlink.png"), "hardlink -> .ssh/id_rsa", true);
  });

  it("resolves symlinked parent directory images across peer nodes with targetNodeId and scope=user_root", async () => {
    const peerBase = outsideTmpDir("syn-v0326-peer-mac-");
    const peerRealBrain = path.join(peerBase, ".poracode", "gemini", "antigravity-cli", "brain", "conv-cross");
    const png = makePngBytes();
    putFile(path.join(peerRealBrain, "cross-shot.png"), png);
    fs.symlinkSync(path.join(peerBase, ".poracode", "gemini"), path.join(peerBase, ".gemini"));

    const peerDataDir = outsideTmpDir("syn-v0326-peer-data-");
    const localDataDir = outsideTmpDir("syn-v0326-local-data-");
    const peerToken = "peer-secret-" + randomUUID();
    const peerCtx = {
      machine: { machineId: "mac-machine-01", hostname: "macbook", displayName: "Mac", osKind: "mac" as const },
      dir: peerDataDir,
      db: { projects: () => [], threads: () => [] },
      engine: { meta: { read: () => ({ threads: {} }) } },
    } as unknown as Parameters<typeof resolveLocalNodeFileCandidates>[0];

    const foreignPrefix = "/Users/mac-owner";
    const remoteRequests: string[][] = [];
    const server = http.createServer(async (req, res) => {
      if (req.method !== "POST" || req.url !== "/api/fs/files/resolve") {
        res.writeHead(404).end();
        return;
      }
      if (req.headers.authorization !== `Bearer ${peerToken}`) {
        res.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { candidates: string[] };
      remoteRequests.push(body.candidates);

      // Map virtual Mac home path to peer's real symlinked parent directory, then run real resolveLocalNodeFileCandidates
      const mapped = body.candidates.map((c) =>
        c.startsWith(foreignPrefix + "/") ? path.join(peerBase, c.slice(foreignPrefix.length + 1)) : c,
      );
      const localRes = resolveLocalNodeFileCandidates(peerCtx, "", mapped);
      const responseBody = {
        results: localRes.results.map((r, i) => ({
          ...r,
          candidate: body.candidates[i]!,
        })),
      };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(responseBody));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    onTestFinished(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("failed to bind peer mock server");
    const peerUrl = `http://127.0.0.1:${addr.port}`;

    const localCtx = {
      machine: { machineId: "wsl-machine-01", hostname: "wsl", displayName: "WSL", osKind: "linux" as const },
      dir: localDataDir,
      db: { projects: () => [], threads: () => [] },
      engine: { meta: { read: () => ({ threads: {} }) } },
      nodeConfigs: () => [
        { nodeId: "local", label: "WSL", baseUrl: "http://127.0.0.1:18999", token: "", isLocal: true },
        { nodeId: "peer-mac", label: "Mac", baseUrl: peerUrl, token: peerToken, isLocal: false },
      ],
      lastNodeStatus: [
        { nodeId: "peer-mac", machineId: "mac-machine-01", online: true, osKind: "mac" as const },
      ],
    } as unknown as Parameters<typeof resolveNodeFileCandidates>[0];

    const foreignSymlinkImage = `${foreignPrefix}/.gemini/antigravity-cli/brain/conv-cross/cross-shot.png`;
    const foreignSensitive = `${foreignPrefix}/.ssh/id_rsa`;

    const res = await resolveNodeFileCandidates(localCtx, "", {
      candidates: [foreignSymlinkImage, foreignSensitive],
      allowCrossNode: true,
      sourceMachineId: "mac-machine-01",
    });

    expect(res.results[0]?.status).toBe("resolved");
    expect(res.results[0]?.matches[0]).toMatchObject({
      targetNodeId: "peer-mac",
      targetMachineId: "mac-machine-01",
      scope: "user_root",
    });
    expect(res.results[0]?.matches[0]?.absPath).toBe(fs.realpathSync(path.join(peerRealBrain, "cross-shot.png")));

    // Sensitive path is rejected locally and never forwarded to peer
    expect(res.results[1]?.status).toBe("outside");
    expect(res.results[1]?.errorCode).toBe(FILE_ERROR_CODES.SENSITIVE_PATH);
    expect(remoteRequests).toEqual([[foreignSymlinkImage]]);
  });

  it("B01: rejects disguised plaintext .png in fixed user_root (os.tmpdir) across resolve/preview/raw/chunk while keeping normal .txt 200", async () => {
    const fixedBase = fixedTmpDir("syn-v0326-b01-disguised-");
    const disguisedPng = putFile(
      path.join(fixedBase, "disguised-in-tmp.png"),
      "SECRET_TEXT_PRETENDING_TO_BE_PNG",
    );
    const normalTxtContent = "normal text inside fixed user_root\n";
    const normalTxt = putFile(path.join(fixedBase, "notes.txt"), normalTxtContent);

    const { req } = await isolatedKernel();
    await assertRejected403(req, disguisedPng, "fixed user_root disguised-in-tmp.png", true);

    // Confirm normal .txt in the same fixed user_root directory remains readable (200)
    const resolveRes = await req("/api/fs/files/resolve", { body: { candidates: [normalTxt] } });
    expect(resolveRes.status).toBe(200);
    const resolved = ResolveFilesResponse.parse(await resolveRes.json());
    expect(resolved.results[0]?.status).toBe("resolved");
    expect(resolved.results[0]?.matches[0]?.scope).toBe("user_root");

    const previewRes = await req(
      "/api/fs/files/preview?" + new URLSearchParams({ scope: "user_root", path: normalTxt }),
    );
    expect(previewRes.status).toBe(200);
    const preview = ExtendedFilePreviewResponse.parse(await previewRes.json());
    expect(preview.kind).toBe("text");

    const rawRes = await req(
      "/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: normalTxt }),
    );
    expect(rawRes.status).toBe(200);
    expect(await rawRes.text()).toBe(normalTxtContent);
  });

  it("B01: enforces single-hardlink (nlink === 1) gate independently even when magic bytes are valid PNG", async () => {
    const png = makePngBytes();

    // 1. Fixed user_root (os.tmpdir)
    const fixedBase = fixedTmpDir("syn-v0326-b01-hardlink-fixed-");
    const fixedRealPng = putFile(path.join(fixedBase, "real.png"), png);
    const fixedHardlinkPng = path.join(fixedBase, "hardlink-real.png");
    fs.linkSync(fixedRealPng, fixedHardlinkPng);
    expect(fs.statSync(fixedHardlinkPng).nlink).toBe(2);

    // 2. Outside dir (both direct and via symlinked parent dir)
    const outsideBase = outsideTmpDir("syn-v0326-b01-hardlink-out-");
    const outRealDir = path.join(outsideBase, "real-dir");
    const outRealPng = putFile(path.join(outRealDir, "real.png"), png);
    const outHardlinkPng = path.join(outRealDir, "hardlink-real.png");
    fs.linkSync(outRealPng, outHardlinkPng);
    expect(fs.statSync(outHardlinkPng).nlink).toBe(2);
    const outSymlinkParent = path.join(outsideBase, "linked-dir");
    fs.symlinkSync(outRealDir, outSymlinkParent);

    const { req } = await isolatedKernel();
    await assertRejected403(req, fixedHardlinkPng, "fixed user_root valid-PNG hardlink (nlink=2)", true);
    await assertRejected403(req, outHardlinkPng, "outside valid-PNG hardlink (nlink=2)", true);
    await assertRejected403(
      req,
      path.join(outSymlinkParent, "hardlink-real.png"),
      "outside symlink parent valid-PNG hardlink (nlink=2)",
      true,
    );
  });

  it("B03: resolves project-relative raster images under symlinked parent dirs while still rejecting .ssh, fake .png, and .txt with 403", async () => {
    const extBase = outsideTmpDir("syn-v0326-b03-ext-");
    const extImgDir = path.join(extBase, "ext-images");
    const jpg = makeJpegBytes();
    const png = makePngBytes();
    putFile(path.join(extImgDir, "brain", "pic.jpg"), jpg);
    putFile(path.join(extImgDir, "pic.jpg"), jpg);
    putFile(path.join(extImgDir, "fake.png"), "not a real png image");
    putFile(path.join(extImgDir, "secret.txt"), "non-image text outside project");

    const extSshDir = path.join(extBase, ".ssh");
    putFile(path.join(extSshDir, "fake.png"), png);

    const projBase = outsideTmpDir("syn-v0326-b03-proj-");
    const projCwd = path.join(projBase, "my-app");
    fs.mkdirSync(projCwd, { recursive: true });
    fs.symlinkSync(extImgDir, path.join(projCwd, ".gemini"));
    fs.symlinkSync(extImgDir, path.join(projCwd, "assets"));
    fs.symlinkSync(extSshDir, path.join(projCwd, "ssh-link"));

    const { f, req } = await isolatedKernel();
    const proj = await f.client.createProject({ name: "b03-proj", cwd: projCwd });

    const resolveRes = await req(`/api/projects/${proj.projectId}/files/resolve`, {
      body: {
        candidates: [
          ".gemini/brain/pic.jpg",
          "./assets/pic.jpg",
          "ssh-link/fake.png",
          "assets/fake.png",
          "assets/secret.txt",
        ],
      },
    });
    expect(resolveRes.status).toBe(200);
    const resolved = ResolveFilesResponse.parse(await resolveRes.json());

    // Positive: .gemini/brain/pic.jpg & ./assets/pic.jpg resolve to user_root and serve exact JPEG bytes
    for (const [idx, label] of [
      [0, ".gemini/brain/pic.jpg"],
      [1, "./assets/pic.jpg"],
    ] as const) {
      expect(resolved.results[idx]?.status, `${label} resolve status`).toBe("resolved");
      const match = resolved.results[idx]!.matches[0]!;
      expect(match.scope, `${label} scope`).toBe("user_root");
      const rawRes = await req(
        "/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: match.nodePath ?? match.absPath }),
      );
      expect(rawRes.status, `${label} raw HTTP 200`).toBe(200);
      const buf = Buffer.from(await rawRes.arrayBuffer());
      expect(buf.equals(jpg), `${label} exact JPEG bytes`).toBe(true);
    }

    // Negative: symlink -> .ssh/fake.png, disguised fake.png, and non-image secret.txt are all outside / SENSITIVE_PATH
    for (const [idx, label, relPath] of [
      [2, "ssh-link/fake.png", "ssh-link/fake.png"],
      [3, "assets/fake.png", "assets/fake.png"],
      [4, "assets/secret.txt", "assets/secret.txt"],
    ] as const) {
      expect(resolved.results[idx]?.status, `${label} resolve status`).toBe("outside");
      expect(resolved.results[idx]?.errorCode, `${label} errorCode`).toBe(FILE_ERROR_CODES.SENSITIVE_PATH);

      const projRawRes = await req(
        `/api/projects/${proj.projectId}/files/raw?` + new URLSearchParams({ path: relPath }),
      );
      expect(projRawRes.status, `${label} project raw 403`).toBe(403);

      const absViaProj = path.join(projCwd, relPath);
      const nodeRawRes = await req(
        "/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: absViaProj }),
      );
      expect(nodeRawRes.status, `${label} user_root raw 403`).toBe(403);
    }
  });

  it("N03: deleted historical project directory does not block absolute symlinked raster image, while relative-only candidates still return 404", async () => {
    const extBase = outsideTmpDir("syn-v0326-n03-ext-");
    const realImgDir = path.join(extBase, "real-img");
    const png = makePngBytes();
    putFile(path.join(realImgDir, "kept.png"), png);
    const symlinkDir = path.join(extBase, "linked-img");
    fs.symlinkSync(realImgDir, symlinkDir);
    const absSymlinkImg = path.join(symlinkDir, "kept.png");

    const projBase = outsideTmpDir("syn-v0326-n03-proj-");
    const projCwd = path.join(projBase, "vanished-project");
    fs.mkdirSync(projCwd, { recursive: true });

    const { f, req } = await isolatedKernel();
    const proj = await f.client.createProject({ name: "n03-vanished", cwd: projCwd });

    // Remove the registered project directory
    fs.rmSync(projCwd, { recursive: true, force: true });
    expect(fs.existsSync(projCwd)).toBe(false);

    // 1. Mixed batch with absolute symlink image + relative path: succeeds (200) and resolves the absolute image
    const mixedRes = await req(`/api/projects/${proj.projectId}/files/resolve`, {
      body: { candidates: [absSymlinkImg, "src/missing.png"] },
    });
    expect(mixedRes.status).toBe(200);
    const mixedParsed = ResolveFilesResponse.parse(await mixedRes.json());
    expect(mixedParsed.results[0]?.status).toBe("resolved");
    const match = mixedParsed.results[0]!.matches[0]!;
    expect(match.scope).toBe("user_root");

    const rawRes = await req(
      "/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: match.nodePath ?? match.absPath }),
    );
    expect(rawRes.status).toBe(200);
    expect(Buffer.from(await rawRes.arrayBuffer()).equals(png)).toBe(true);

    // 2. Relative-only batch on deleted project still returns 404
    const relOnlyRes = await req(`/api/projects/${proj.projectId}/files/resolve`, {
      body: { candidates: ["src/missing.png"] },
    });
    expect(relOnlyRes.status).toBe(404);
  });

  it("R2-B02: resolves cross-node symlinked raster image on cold start with empty lastNodeStatus, carries peer targetMachineId, and reads exact raw bytes via peer HTTP route", async () => {
    const peerBase = outsideTmpDir("syn-v0326-r2b02-peer-fs-");
    const peerRealBrain = path.join(peerBase, ".poracode", "gemini", "antigravity-cli", "brain", "conv-cold");
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const realFile = putFile(path.join(peerRealBrain, "cold-shot.png"), png);
    fs.symlinkSync(path.join(peerBase, ".poracode", "gemini"), path.join(peerBase, ".gemini"));

    // 1. Start real isolated peer HTTP kernel with stable machineId
    const peerDataDir = outsideTmpDir("syn-v0326-r2b02-peer-data-");
    const peerMachineId = "mac-cold-peer-99";
    putFile(
      path.join(peerDataDir, "machine.json"),
      JSON.stringify({
        machineId: peerMachineId,
        displayName: "Peer Mac",
        hostname: "peer-mac",
        osKind: "mac",
      }),
    );
    const peerToken = "peer-cold-" + randomUUID();
    const peer = await isolatedKernel({ dataDir: peerDataDir, authToken: peerToken });

    // Thin HTTP path-prefix proxy in front of peer's real /api/fs/files/resolve route so the virtual
    // foreign /Users/mac-cold-owner/... path never resolves locally on the Linux/WSL source node,
    // while every resolve result & targetMachineId comes straight from peer's real HTTP handler.
    const foreignPrefix = "/Users/mac-cold-owner";
    const proxyServer = http.createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/api/fs/files/resolve") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { candidates: string[] };
        const mapped = body.candidates.map((c) =>
          c.startsWith(foreignPrefix + "/") ? path.join(peerBase, c.slice(foreignPrefix.length + 1)) : c,
        );
        const upstream = await fetch(`${peer.f.url}/api/fs/files/resolve`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
          },
          body: JSON.stringify({ ...body, candidates: mapped, allowCrossNode: false }),
        });
        const text = await upstream.text();
        if (!upstream.ok) {
          res.writeHead(upstream.status, { "content-type": "application/json" }).end(text);
          return;
        }
        const parsed = ResolveFilesResponse.parse(JSON.parse(text));
        const remapped = {
          results: parsed.results.map((r, i) => ({
            ...r,
            candidate: body.candidates[i]!,
          })),
        };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(remapped));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()));
    onTestFinished(async () => {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    });
    const proxyAddr = proxyServer.address();
    if (!proxyAddr || typeof proxyAddr === "string") throw new Error("failed to bind peer proxy server");
    const proxyUrl = `http://127.0.0.1:${proxyAddr.port}`;

    // 2. Start real isolated source HTTP kernel with NO probe-cache.json (cold start: lastNodeStatus === [])
    const sourceDataDir = outsideTmpDir("syn-v0326-r2b02-src-data-");
    putFile(
      path.join(sourceDataDir, "machine.json"),
      JSON.stringify({
        machineId: "wsl-cold-src-01",
        displayName: "Source WSL",
        hostname: "src-wsl",
        osKind: "wsl",
      }),
    );
    putFile(
      path.join(sourceDataDir, "nodes.json"),
      JSON.stringify([
        {
          nodeId: "peer-mac",
          label: "Mac",
          baseUrl: proxyUrl,
          token: peerToken,
          isLocal: false,
        },
      ]),
    );
    const source = await isolatedKernel({ dataDir: sourceDataDir });
    expect(fs.existsSync(path.join(sourceDataDir, "modules", "machines", "probe-cache.json"))).toBe(false);

    const foreignSymlinkImage = `${foreignPrefix}/.gemini/antigravity-cli/brain/conv-cold/cold-shot.png`;
    const expectedRealPath = fs.realpathSync(realFile);

    // 2a. Real HTTP resolve through cold-started source kernel
    const httpResolveRes = await source.req("/api/fs/files/resolve", {
      body: { candidates: [foreignSymlinkImage], allowCrossNode: true },
    });
    expect(httpResolveRes.status).toBe(200);
    const httpResolved = ResolveFilesResponse.parse(await httpResolveRes.json());
    expect(httpResolved.results[0]?.status).toBe("resolved");
    const httpMatch = httpResolved.results[0]!.matches[0]!;
    expect(httpMatch).toMatchObject({
      targetNodeId: "peer-mac",
      targetMachineId: peerMachineId,
      scope: "user_root",
      absPath: expectedRealPath,
      nodePath: expectedRealPath,
    });

    // 2b. Explicit empty lastNodeStatus: [] guard via resolveNodeFileCandidates against the same real peer HTTP route
    const coldCtx = {
      machine: { machineId: "wsl-cold-src-01", hostname: "src-wsl", displayName: "Source WSL", osKind: "wsl" as const },
      dir: outsideTmpDir("syn-v0326-r2b02-direct-"),
      db: { projects: () => [], threads: () => [] },
      engine: { meta: { read: () => ({ threads: {} }) } },
      nodeConfigs: () => [
        { nodeId: "local", label: "WSL", baseUrl: source.f.url, token: "", isLocal: true },
        { nodeId: "peer-mac", label: "Mac", baseUrl: proxyUrl, token: peerToken, isLocal: false },
      ],
      lastNodeStatus: [],
    } as unknown as Parameters<typeof resolveNodeFileCandidates>[0];
    const directResolved = await resolveNodeFileCandidates(coldCtx, "", {
      candidates: [foreignSymlinkImage],
      allowCrossNode: true,
    });
    expect(directResolved.results[0]?.status).toBe("resolved");
    const directMatch = directResolved.results[0]!.matches[0]!;
    expect(directMatch).toMatchObject({
      targetNodeId: "peer-mac",
      targetMachineId: peerMachineId,
      scope: "user_root",
      nodePath: expectedRealPath,
    });

    // 3. Use resolved nodePath directly to read raw bytes from peer's real GET /api/fs/files/raw route
    const rawRes = await peer.req(
      "/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: httpMatch.nodePath! }),
    );
    expect(rawRes.status).toBe(200);
    const rawBuf = Buffer.from(await rawRes.arrayBuffer());
    expect(rawBuf.equals(png)).toBe(true);
  });

  it("R2-B03: prevents cross-project image leak for same-named relative paths under symlinked dirs and fails closed on .ssh symlink with 403 FILE_SENSITIVE_PATH", async () => {
    const pngA = makePngBytes();
    const pngB = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    expect(pngA.equals(pngB)).toBe(false);

    const extBase = outsideTmpDir("syn-v0326-r2b03-ext-");
    const extAssetsA = path.join(extBase, "ext-assets-a");
    const realImgA = putFile(path.join(extAssetsA, "a.png"), pngA);
    const extSshDir = path.join(extBase, ".ssh");
    putFile(path.join(extSshDir, "fake.png"), pngA);

    const workspaceBase = outsideTmpDir("syn-v0326-r2b03-ws-");
    const projACwd = path.join(workspaceBase, "proj-a");
    const projBCwd = path.join(workspaceBase, "proj-b");
    fs.mkdirSync(projACwd, { recursive: true });
    fs.symlinkSync(extAssetsA, path.join(projACwd, "assets"));
    fs.symlinkSync(extSshDir, path.join(projACwd, "ssh-assets"));

    // Project B has ordinary files at the exact same relative paths
    putFile(path.join(projBCwd, "assets", "a.png"), pngB);
    putFile(path.join(projBCwd, "ssh-assets", "fake.png"), pngB);

    const { f, req } = await isolatedKernel();
    const projA = await f.client.createProject({ name: "r2-b03-proj-a", cwd: projACwd });
    await f.client.createProject({ name: "r2-b03-proj-b", cwd: projBCwd });

    const resolveRes = await req(`/api/projects/${projA.projectId}/files/resolve`, {
      body: {
        candidates: ["assets/a.png", "./assets/a.png", "ssh-assets/fake.png"],
      },
    });
    expect(resolveRes.status).toBe(200);
    const resolved = ResolveFilesResponse.parse(await resolveRes.json());

    // 1. Both assets/a.png and ./assets/a.png resolve strictly to Project A's external symlink image (PNG-A, never PNG-B)
    const expectedRealA = fs.realpathSync(realImgA);
    for (const [idx, label] of [
      [0, "assets/a.png"],
      [1, "./assets/a.png"],
    ] as const) {
      expect(resolved.results[idx]?.status, `${label} resolve status`).toBe("resolved");
      const match = resolved.results[idx]!.matches[0]!;
      expect(match.scope, `${label} scope`).toBe("user_root");
      expect(match.absPath, `${label} absPath matches Project A`).toBe(expectedRealA);
      const rawRes = await req(
        "/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: match.nodePath ?? match.absPath }),
      );
      expect(rawRes.status, `${label} raw HTTP 200`).toBe(200);
      const rawBuf = Buffer.from(await rawRes.arrayBuffer());
      expect(rawBuf.equals(pngA), `${label} bytes strictly equal PNG-A`).toBe(true);
      expect(rawBuf.equals(pngB), `${label} bytes must not equal PNG-B`).toBe(false);
    }

    // 2. Same-named ssh-assets/fake.png pointing into .ssh returns outside + FILE_SENSITIVE_PATH (never falls back to Project B)
    expect(resolved.results[2]?.status).toBe("outside");
    expect(resolved.results[2]?.errorCode).toBe(FILE_ERROR_CODES.SENSITIVE_PATH);
    expect(resolved.results[2]?.matches).toHaveLength(0);

    const projRawRes = await req(
      `/api/projects/${projA.projectId}/files/raw?` + new URLSearchParams({ path: "ssh-assets/fake.png" }),
    );
    expect(projRawRes.status).toBe(403);
    const nodeRawRes = await req(
      "/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: path.join(projACwd, "ssh-assets", "fake.png") }),
    );
    expect(nodeRawRes.status).toBe(403);
  });

  it("R2-N03: deleted historical project mixed resolve never leaks relative image from another registered project B", async () => {
    const pngA = makePngBytes();
    const pngB = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    expect(pngA.equals(pngB)).toBe(false);

    const extBase = outsideTmpDir("syn-v0326-r2n03-ext-");
    const realImgDir = path.join(extBase, "real-img");
    putFile(path.join(realImgDir, "abs-kept.png"), pngA);
    const symlinkDir = path.join(extBase, "linked-img");
    fs.symlinkSync(realImgDir, symlinkDir);
    const absSymlinkImg = path.join(symlinkDir, "abs-kept.png");
    const fileUriSymlinkImg = pathToFileURL(absSymlinkImg).href;

    const wsBase = outsideTmpDir("syn-v0326-r2n03-ws-");
    const projACwd = path.join(wsBase, "deleted-proj-a");
    const projBCwd = path.join(wsBase, "active-proj-b");
    fs.mkdirSync(projACwd, { recursive: true });
    putFile(path.join(projBCwd, "assets", "rel.png"), pngB);

    const { f, req } = await isolatedKernel();
    const projA = await f.client.createProject({ name: "r2-n03-proj-a", cwd: projACwd });
    const threadA = await f.client.createThread({ projectId: projA.projectId, entryId: "mock" });
    await f.client.createProject({ name: "r2-n03-proj-b", cwd: projBCwd });

    // Delete Project A's directory while Project B remains intact with assets/rel.png
    fs.rmSync(projACwd, { recursive: true, force: true });
    expect(fs.existsSync(projACwd)).toBe(false);

    for (const [label, absCandidate] of [
      ["raw abs symlink", absSymlinkImg],
      ["file:/// abs symlink", fileUriSymlinkImg],
    ] as const) {
      const mixedRes = await req(`/api/projects/${projA.projectId}/files/resolve`, {
        body: { threadId: threadA.threadId, candidates: [absCandidate, "assets/rel.png"] },
      });
      expect(mixedRes.status, `${label} HTTP 200`).toBe(200);
      const parsed = ResolveFilesResponse.parse(await mixedRes.json());

      // Item 0: absolute symlink image resolves & serves exact PNG-A bytes
      expect(parsed.results[0]?.status, `${label} item 0 status`).toBe("resolved");
      const match = parsed.results[0]!.matches[0]!;
      expect(match.scope, `${label} item 0 scope`).toBe("user_root");
      const rawRes = await req(
        "/api/fs/files/raw?" + new URLSearchParams({ scope: "user_root", path: match.nodePath ?? match.absPath }),
      );
      expect(rawRes.status, `${label} item 0 raw HTTP 200`).toBe(200);
      expect(Buffer.from(await rawRes.arrayBuffer()).equals(pngA), `${label} item 0 exact bytes`).toBe(true);

      // Item 1: relative candidate returns missing + FILE_NOT_FOUND (never cross-reads Project B's assets/rel.png)
      expect(parsed.results[1]?.status, `${label} item 1 status`).toBe("missing");
      expect(parsed.results[1]?.errorCode, `${label} item 1 errorCode`).toBe(FILE_ERROR_CODES.NOT_FOUND);
      expect(parsed.results[1]?.matches, `${label} item 1 matches empty`).toHaveLength(0);
    }
  });
});
