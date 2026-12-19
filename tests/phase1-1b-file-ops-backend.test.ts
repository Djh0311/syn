import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mutateProjectFile, normalizePasteSourcePath } from "../src/kernel/projectFileOps";
import { copyLocalFile, readClipboardFiles, stageTempFileCopy } from "../src/main/fileClipboard";
import { RemoteHttpError } from "../src/shared/remoteClient";
import { fixture } from "./kernelFixture";

const ipcMock = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  clipboardStore: new Map<string, Buffer>(),
  openPath: vi.fn(async (_p: string) => ""),
  trashItem: vi.fn(async (_p: string) => {}),
  trusted: vi.fn(),
  exposedApi: undefined as Record<string, unknown> | undefined,
}));

vi.mock("electron", () => ({
  app: {
    on: vi.fn(),
    setAsDefaultProtocolClient: vi.fn(),
    whenReady: () => new Promise(() => {}),
  },
  ipcMain: {
    handle: (channel: string, fn: (...args: any[]) => any) => {
      ipcMock.handlers.set(channel, fn);
    },
    on: vi.fn(),
  },
  ipcRenderer: {
    on: vi.fn(),
    removeListener: vi.fn(),
    send: vi.fn(),
    invoke: (channel: string, ...args: any[]) => {
      const handler = ipcMock.handlers.get(channel);
      if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
      return handler({}, ...args);
    },
  },
  contextBridge: {
    exposeInMainWorld: (_key: string, api: Record<string, unknown>) => {
      ipcMock.exposedApi = api;
    },
  },
  webUtils: { getPathForFile: () => "" },
  shell: {
    openPath: ipcMock.openPath,
    showItemInFolder: vi.fn(),
    trashItem: ipcMock.trashItem,
  },
  clipboard: {
    writeBuffer: (format: string, buf: Buffer) => {
      ipcMock.clipboardStore.set(format, Buffer.from(buf));
    },
    readBuffer: (format: string) => ipcMock.clipboardStore.get(format) ?? Buffer.alloc(0),
    readText: () => "",
  },
}));

vi.mock("../src/main/spotlightWindow", () => ({
  TrustedWindows: class {
    assert = ipcMock.trusted;
  },
  createSpotlight: vi.fn(),
  shortcutController: vi.fn(),
}));
vi.mock("../src/main/services", () => ({ createServices: vi.fn() }));
vi.mock("../src/shared/blackbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/shared/blackbox")>()),
  createBlackboxLogger: () => ({ write: vi.fn() }),
  installCrashHandlers: vi.fn(),
  mirrorProcessOutput: vi.fn(),
}));

const tempDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMemoryClipboard() {
  const store = new Map<string, Buffer>();
  return {
    store,
    clipboard: {
      writeBuffer: (format: string, buf: Buffer) => {
        store.set(format, Buffer.from(buf));
      },
      readBuffer: (format: string) => store.get(format) ?? Buffer.alloc(0),
    } as unknown as Electron.Clipboard,
  };
}

afterAll(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("phase1 1B: projectFileOps & projectFilesRoutes", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("supports create_file, create_dir, rename (including case-only same-inode) and rejects duplicates & invalid names", async () => {
    const projectDir = makeTmpDir("syn-1b-ops-");

    const f1 = await mutateProjectFile(projectDir, { op: "create_file", dirRelPath: "", name: "hello.ts" });
    expect(f1).toEqual({
      ok: true,
      op: "create_file",
      relPath: "hello.ts",
      absPath: fs.realpathSync(path.join(projectDir, "hello.ts")),
    });
    expect(fs.readFileSync(f1.absPath!, "utf8")).toBe("");

    await expect(mutateProjectFile(projectDir, { op: "create_file", dirRelPath: "", name: "hello.ts" })).rejects.toMatchObject({
      status: 409,
      message: "文件「hello.ts」已存在",
    });

    const d1 = await mutateProjectFile(projectDir, { op: "create_dir", dirRelPath: "", name: "src" });
    expect(d1).toEqual({
      ok: true,
      op: "create_dir",
      relPath: "src",
      absPath: fs.realpathSync(path.join(projectDir, "src")),
    });
    await expect(mutateProjectFile(projectDir, { op: "create_dir", dirRelPath: "", name: "src" })).rejects.toMatchObject({
      status: 409,
      message: "文件夹「src」已存在",
    });

    const f2 = await mutateProjectFile(projectDir, { op: "create_file", dirRelPath: "src", name: "a..b.ts" });
    expect(f2.relPath).toBe("src/a..b.ts");

    const f3 = await mutateProjectFile(projectDir, { op: "create_file", dirRelPath: "src", name: "other.ts" });
    expect(f3.relPath).toBe("src/other.ts");

    await expect(
      mutateProjectFile(projectDir, { op: "rename", relPath: "src/a..b.ts", newName: "other.ts" }),
    ).rejects.toMatchObject({ status: 409 });

    const renamed = await mutateProjectFile(projectDir, {
      op: "rename",
      relPath: "src/a..b.ts",
      newName: "index.ts",
    });
    expect(renamed).toEqual({
      ok: true,
      op: "rename",
      relPath: "src/index.ts",
      absPath: fs.realpathSync(path.join(projectDir, "src/index.ts")),
    });
    expect(fs.existsSync(path.join(projectDir, "src/a..b.ts"))).toBe(false);

    // Simulate case-insensitive FS collision where target shares the same inode (hardlink on Linux)
    const lowerFile = path.join(projectDir, "src/Camel.ts");
    const upperAlias = path.join(projectDir, "src/camel.ts");
    fs.writeFileSync(lowerFile, "const x = 1;");
    fs.linkSync(lowerFile, upperAlias);
    const caseRenamed = await mutateProjectFile(projectDir, {
      op: "rename",
      relPath: "src/Camel.ts",
      newName: "camel.ts",
    });
    expect(caseRenamed.ok).toBe(true);
    expect(caseRenamed.relPath).toBe("src/camel.ts");

    for (const badName of ["", ".", "..", "a/b", "a\\b", "a\0b"]) {
      await expect(
        mutateProjectFile(projectDir, { op: "create_file", dirRelPath: "", name: badName }),
      ).rejects.toMatchObject({ status: 400 });
    }
  });

  it("blocks path traversal, null bytes, backslash escapes, symlinks outside root, root self, and .git", async () => {
    const projectDir = makeTmpDir("syn-1b-sec-");
    const outsideDir = makeTmpDir("syn-1b-outside-");
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret");
    fs.mkdirSync(path.join(projectDir, ".git"));
    fs.writeFileSync(path.join(projectDir, ".git/config"), "[core]");
    fs.symlinkSync(outsideDir, path.join(projectDir, "escape-link"));

    for (const badRel of [
      "../outside",
      "src/../../outside",
      "..\\outside",
      "a\0b",
      "\\etc\\passwd",
      "/etc/passwd",
      "C:\\Windows\\System32",
      "escape-link",
      "escape-link/secret.txt",
      ".git",
      ".git/config",
    ]) {
      await expect(
        mutateProjectFile(projectDir, { op: "create_file", dirRelPath: badRel, name: "x.txt" }),
      ).rejects.toMatchObject({ status: expect.any(Number) });
      await expect(
        mutateProjectFile(projectDir, { op: "trash", relPath: badRel }),
      ).rejects.toMatchObject({ status: expect.any(Number) });
      await expect(
        mutateProjectFile(projectDir, { op: "rename", relPath: badRel, newName: "y.txt" }),
      ).rejects.toMatchObject({ status: expect.any(Number) });
    }

    for (const rootRel of ["", "."]) {
      await expect(
        mutateProjectFile(projectDir, { op: "rename", relPath: rootRel, newName: "renamed" }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        mutateProjectFile(projectDir, { op: "trash", relPath: rootRel, allowPermanent: true }),
      ).rejects.toMatchObject({ status: 403 });
    }

    await expect(
      mutateProjectFile(projectDir, { op: "create_dir", dirRelPath: "", name: ".git" }),
    ).rejects.toMatchObject({ status: 403 });
    expect(fs.existsSync(path.join(outsideDir, "secret.txt"))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, ".git/config"))).toBe(true);
  });

  it("trashes via Linux XDG Trash (writing .trashinfo) and via gio trash when available", async () => {
    const baseDir = makeTmpDir("syn-1b-xdg-");
    const projectDir = path.join(baseDir, "proj");
    const xdgDataHome = path.join(baseDir, "xdg-data");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "doc #1.txt"), "hello trash");

    // 1) gio unavailable -> fallback to XDG Trash with .trashinfo
    const resXdg = await mutateProjectFile(
      projectDir,
      { op: "trash", relPath: "doc #1.txt" },
      {
        platform: "linux",
        isWsl: false,
        xdgDataHome,
        now: () => new Date(2026, 11, 13, 10, 20, 30),
        execFileFn: async () => {
          throw Object.assign(new Error("enoent"), { code: "ENOENT" });
        },
      },
    );
    expect(resXdg).toEqual({
      ok: true,
      op: "trash",
      relPath: "doc #1.txt",
      trashedVia: "os_trash",
    });
    expect(fs.existsSync(path.join(projectDir, "doc #1.txt"))).toBe(false);
    const trashedFile = path.join(xdgDataHome, "Trash/files/doc #1.txt");
    const infoFile = path.join(xdgDataHome, "Trash/info/doc #1.txt.trashinfo");
    expect(fs.readFileSync(trashedFile, "utf8")).toBe("hello trash");
    const infoText = fs.readFileSync(infoFile, "utf8");
    expect(infoText).toContain("[Trash Info]");
    expect(infoText).toContain("Path=" + path.join(fs.realpathSync(projectDir), "doc%20%231.txt"));
    expect(infoText).toContain("DeletionDate=2026-12-13T10:20:30");

    // 2) gio trash succeeds
    fs.writeFileSync(path.join(projectDir, "via-gio.txt"), "gio");
    const gioCalls: string[][] = [];
    const resGio = await mutateProjectFile(
      projectDir,
      { op: "trash", relPath: "via-gio.txt" },
      {
        platform: "linux",
        isWsl: false,
        xdgDataHome,
        execFileFn: async (file, args) => {
          gioCalls.push([file, ...args]);
          fs.rmSync(args[args.length - 1]!);
          return { stdout: "", stderr: "" };
        },
      },
    );
    expect(resGio).toEqual({ ok: true, op: "trash", relPath: "via-gio.txt", trashedVia: "os_trash" });
    expect(gioCalls[0]?.slice(0, 2)).toEqual(["gio", "trash"]);
  });

  it("supports macOS ~/.Trash and Windows Recycle Bin, and enforces 2-step permanent confirm on unsupported locations", async () => {
    const baseDir = makeTmpDir("syn-1b-trash-platforms-");
    const projectDir = path.join(baseDir, "proj");
    const darwinTrash = path.join(baseDir, "mac-trash");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(darwinTrash, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "mac.txt"), "m1");
    fs.writeFileSync(path.join(darwinTrash, "mac.txt"), "existing");

    const macRes = await mutateProjectFile(
      projectDir,
      { op: "trash", relPath: "mac.txt" },
      {
        platform: "darwin",
        darwinTrashDir: darwinTrash,
        now: () => new Date(2026, 11, 13, 9, 8, 7),
      },
    );
    expect(macRes).toEqual({ ok: true, op: "trash", relPath: "mac.txt", trashedVia: "os_trash" });
    expect(fs.existsSync(path.join(projectDir, "mac.txt"))).toBe(false);
    expect(fs.readdirSync(darwinTrash).some((name) => name.startsWith("mac ") && name.endsWith(".txt"))).toBe(true);

    // Windows SendToRecycleBin
    fs.writeFileSync(path.join(projectDir, "win.txt"), "w1");
    let capturedEnvTarget = "";
    const winRes = await mutateProjectFile(
      projectDir,
      { op: "trash", relPath: "win.txt" },
      {
        platform: "win32",
        execFileFn: async (file, args, opts) => {
          expect(file).toBe("powershell.exe");
          expect(args.join(" ")).toContain("SendToRecycleBin");
          capturedEnvTarget = opts.env?.SYN_TRASH_TARGET ?? "";
          fs.rmSync(capturedEnvTarget);
          return { stdout: "", stderr: "" };
        },
      },
    );
    expect(winRes.trashedVia).toBe("os_trash");
    expect(capturedEnvTarget).toBe(path.join(fs.realpathSync(projectDir), "win.txt"));

    // Cross-device EXDEV / unsupported trash -> Step 1 requiresPermanentConfirm, Step 2 allowPermanent
    fs.mkdirSync(path.join(projectDir, "untrashable-dir"));
    fs.writeFileSync(path.join(projectDir, "untrashable-dir/inside.txt"), "keep-until-confirmed");
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    });
    const xdgDir = path.join(baseDir, "xdg-exdev");
    let step2: Awaited<ReturnType<typeof mutateProjectFile>>;
    try {
      const step1 = await mutateProjectFile(
        projectDir,
        { op: "trash", relPath: "untrashable-dir" },
        {
          platform: "linux",
          isWsl: false,
          xdgDataHome: xdgDir,
          execFileFn: async () => {
            throw new Error("gio failed");
          },
        },
      );

      expect(step1).toEqual({
        ok: false,
        op: "trash",
        relPath: "untrashable-dir",
        requiresPermanentConfirm: true,
        reason: "当前位置不支持移入回收站，确认后将永久删除且不可恢复",
      });
      // Must not delete without allowPermanent === true
      expect(fs.existsSync(path.join(projectDir, "untrashable-dir/inside.txt"))).toBe(true);
      // Must not leave dangling .trashinfo behind
      expect(fs.readdirSync(path.join(xdgDir, "Trash/info"))).toEqual([]);

      step2 = await mutateProjectFile(
        projectDir,
        { op: "trash", relPath: "untrashable-dir", allowPermanent: true },
        {
          platform: "linux",
          isWsl: false,
          xdgDataHome: xdgDir,
          execFileFn: async () => {
            throw new Error("gio failed");
          },
        },
      );
    } finally {
      renameSpy.mockRestore();
    }
    expect(step2).toEqual({
      ok: true,
      op: "trash",
      relPath: "untrashable-dir",
      trashedVia: "permanent",
    });
    expect(fs.existsSync(path.join(projectDir, "untrashable-dir"))).toBe(false);
  });

  it("pastes files and directories with non-overwriting copy names, blocks self/descendant paste, and normalizes WSL paths", async () => {
    const baseDir = makeTmpDir("syn-1b-paste-");
    const projectDir = path.join(baseDir, "proj");
    const extDir = path.join(baseDir, "external");
    fs.mkdirSync(path.join(projectDir, "folder/sub"), { recursive: true });
    fs.mkdirSync(path.join(extDir, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(extDir, "foo.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(extDir, "pkg/mod.ts"), "export const b = 2;\n");

    // Normalizes Windows drive and WSL UNC paths
    expect(normalizePasteSourcePath("C:\\Users\\demo\\file.txt", { platform: "linux" })).toBe(
      "/mnt/c/Users/demo/file.txt",
    );
    expect(
      normalizePasteSourcePath("\\\\wsl.localhost\\Ubuntu\\tmp\\demo.txt", {
        platform: "linux",
        wslDistroName: "Ubuntu",
      }),
    ).toBe("/tmp/demo.txt");

    // First paste
    const p1 = await mutateProjectFile(projectDir, {
      op: "paste",
      sourceAbsPaths: [path.join(extDir, "foo.ts"), path.join(extDir, "pkg")],
      targetDirRelPath: "",
    });
    expect(p1).toEqual({ ok: true, op: "paste", relPaths: ["foo.ts", "pkg"], relPath: "foo.ts" });

    // Second paste generates "foo (副本).ts" and "pkg (副本)"
    const p2 = await mutateProjectFile(projectDir, {
      op: "paste",
      sourceAbsPaths: [path.join(extDir, "foo.ts"), path.join(extDir, "pkg")],
      targetDirRelPath: "",
    });
    expect(p2.relPaths).toEqual(["foo (副本).ts", "pkg (副本)"]);

    // Third paste via WSL UNC path generates "foo (副本 2).ts"
    const realFoo = fs.realpathSync(path.join(extDir, "foo.ts"));
    const wslUncFoo = `\\\\wsl.localhost\\Ubuntu${realFoo.replace(/\//g, "\\")}`;
    const p3 = await mutateProjectFile(
      projectDir,
      {
        op: "paste",
        sourceAbsPaths: [wslUncFoo],
        targetDirRelPath: "",
      },
      { platform: "linux", wslDistroName: "Ubuntu" },
    );
    expect(p3.relPaths).toEqual(["foo (副本 2).ts"]);
    expect(fs.readFileSync(path.join(projectDir, "foo (副本 2).ts"), "utf8")).toBe("export const a = 1;\n");

    // Self / descendant directory paste blocked
    await expect(
      mutateProjectFile(projectDir, {
        op: "paste",
        sourceAbsPaths: [path.join(projectDir, "folder")],
        targetDirRelPath: "folder",
      }),
    ).rejects.toMatchObject({ status: 400, message: "不能将文件夹粘贴到其自身或子文件夹中" });

    await expect(
      mutateProjectFile(projectDir, {
        op: "paste",
        sourceAbsPaths: [path.join(projectDir, "folder")],
        targetDirRelPath: "folder/sub",
      }),
    ).rejects.toMatchObject({ status: 400, message: "不能将文件夹粘贴到其自身或子文件夹中" });
  });

  it("handles POST /api/projects/:id/files/mutate and delegated /files/* routes end-to-end via kernel HTTP", async () => {
    const dir = makeTmpDir("syn-1b-http-");
    const dataDir = path.join(dir, "data");
    const kbDir = path.join(dir, "kb");
    const projDir = path.join(dir, "proj");
    fs.mkdirSync(kbDir, { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, "readme.md"), "# Hello\n");

    const authToken = randomUUID();
    const k = await fixture({ dataDir, kbDir, authToken });
    try {
      const createdProj = await k.client.createProject({ name: "1B Test", cwd: projDir });
      const listed = await k.client.listProjectFiles(createdProj.projectId, "");
      expect(listed.entries.map((e) => e.name)).toContain("readme.md");

      const preview = await k.client.getFilePreview(createdProj.projectId, "readme.md");
      expect(preview.kind).toBe("markdown");

      const created = await k.client.mutateProjectFile(createdProj.projectId, {
        op: "create_file",
        dirRelPath: "",
        name: "note.txt",
      });
      expect(created.ok).toBe(true);
      expect(created.relPath).toBe("note.txt");

      const renamed = await k.client.mutateProjectFile(createdProj.projectId, {
        op: "rename",
        relPath: "note.txt",
        newName: "note-2.txt",
      });
      expect(renamed.relPath).toBe("note-2.txt");

      await expect(
        k.client.mutateProjectFile(createdProj.projectId, {
          op: "create_file",
          dirRelPath: "..",
          name: "evil.txt",
        }),
      ).rejects.toBeInstanceOf(RemoteHttpError);
    } finally {
      await k.dispose();
    }
  });
});

describe("phase1 1B: fileClipboard, Electron main IPC & preload", () => {
  it("writes and reads file & folder clipboard entries across linux, darwin, and win32", async () => {
    const dir = makeTmpDir("syn-1b-clip-");
    const fileA = path.join(dir, "a.txt");
    const dirB = path.join(dir, "folder");
    fs.writeFileSync(fileA, "a");
    fs.mkdirSync(dirB);

    // Linux: text/uri-list (file + directory) & gnome-copied-files fallback
    const linuxClip = makeMemoryClipboard();
    await copyLocalFile(dirB, linuxClip.clipboard, { platform: "linux" });
    expect(await readClipboardFiles(linuxClip.clipboard, { platform: "linux" })).toEqual([dirB]);

    linuxClip.clipboard.writeBuffer(
      "text/uri-list",
      Buffer.from(`# comment\n${pathToFileURL(fileA).href}\r\n${pathToFileURL(dirB).href}\r\n`),
    );
    expect(await readClipboardFiles(linuxClip.clipboard, { platform: "linux" })).toEqual([fileA, dirB]);

    const gnomeOnly = makeMemoryClipboard();
    gnomeOnly.clipboard.writeBuffer(
      "x-special/gnome-copied-files",
      Buffer.from(`copy\n${pathToFileURL(fileA).href}\n${pathToFileURL(dirB).href}`),
    );
    expect(await readClipboardFiles(gnomeOnly.clipboard, { platform: "linux" })).toEqual([fileA, dirB]);

    // macOS: public.file-url + NSFilenamesPboardType plist
    const macClip = makeMemoryClipboard();
    await copyLocalFile(fileA, macClip.clipboard, { platform: "darwin" });
    expect(await readClipboardFiles(macClip.clipboard, { platform: "darwin" })).toEqual([fileA]);

    macClip.clipboard.writeBuffer(
      "NSFilenamesPboardType",
      Buffer.from(
        `<plist version="1.0"><array><string>/Users/demo/A &amp; B.txt</string><string>/Users/demo/Dir</string></array></plist>`,
      ),
    );
    expect(await readClipboardFiles(macClip.clipboard, { platform: "darwin" })).toEqual([
      "/Users/demo/A & B.txt",
      "/Users/demo/Dir",
      fileA,
    ]);

    // Windows: SetFileDropList + GetFileDropList (multi & single)
    const winClip = makeMemoryClipboard();
    let capturedWinPath = "";
    await copyLocalFile("C:\\work\\My Folder", winClip.clipboard, {
      platform: "win32",
      execFileFn: async (file, _args, opts) => {
        expect(file).toBe("powershell.exe");
        capturedWinPath = opts.env?.SYN_COPY_LOCAL_FILE ?? "";
        return { stdout: "", stderr: "" };
      },
    });
    expect(capturedWinPath).toBe("C:\\work\\My Folder");

    expect(
      await readClipboardFiles(winClip.clipboard, {
        platform: "win32",
        execFileFn: async () => ({ stdout: '["C:\\\\work\\\\a.txt","C:\\\\work\\\\dir"]', stderr: "" }),
      }),
    ).toEqual(["C:\\work\\a.txt", "C:\\work\\dir"]);

    expect(
      await readClipboardFiles(winClip.clipboard, {
        platform: "win32",
        execFileFn: async () => ({ stdout: '"C:\\\\work\\\\only.txt"', stderr: "" }),
      }),
    ).toEqual(["C:\\work\\only.txt"]);
  });

  it("stages temp file copies safely for clipboard copy and system open", async () => {
    const tmpBase = makeTmpDir("syn-1b-stage-");
    const { clipboard } = makeMemoryClipboard();
    const opened: string[] = [];

    const copyResult = await stageTempFileCopy(
      {
        suggestedName: "../../secret/report.pdf",
        bytes: new Uint8Array([1, 2, 3, 4]),
        copyToClipboard: true,
      },
      clipboard,
      async (p) => {
        opened.push(p);
        return "";
      },
      { platform: "linux", tmpDir: tmpBase },
    );
    expect(copyResult.tempPath.startsWith(path.join(tmpBase, "syn-remote-copies") + path.sep)).toBe(true);
    expect(path.basename(copyResult.tempPath)).toBe("report.pdf");
    expect(fs.readFileSync(copyResult.tempPath)).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(opened).toEqual([]);
    expect(await readClipboardFiles(clipboard, { platform: "linux" })).toEqual([copyResult.tempPath]);

    const openResult = await stageTempFileCopy(
      {
        suggestedName: "diagram.png",
        bytes: new Uint8Array([9, 8, 7]),
        sourceLabel: "Mac Studio",
        openWithSystem: true,
      },
      clipboard,
      async (p) => {
        opened.push(p);
        return "";
      },
      { platform: "linux", tmpDir: tmpBase },
    );
    expect(path.basename(openResult.tempPath)).toBe("diagram (Mac Studio 副本).png");
    expect(opened).toEqual([openResult.tempPath]);

    await expect(
      stageTempFileCopy(
        { suggestedName: "bad.pdf", bytes: new Uint8Array([1]), openWithSystem: true },
        clipboard,
        async () => "打开失败",
        { platform: "linux", tmpDir: tmpBase },
      ),
    ).rejects.toThrow("打开失败");
  });

  it("registers main IPC handlers and preload bridge methods for clipboard, temp copy, and trashLocalItem", async () => {
    vi.resetModules();
    ipcMock.handlers.clear();
    ipcMock.clipboardStore.clear();
    ipcMock.openPath.mockClear();
    ipcMock.trashItem.mockClear();
    ipcMock.trusted.mockImplementation(() => {});

    await import("../src/main/main");
    await import("../src/main/preload");

    const api = ipcMock.exposedApi as {
      copyFile: (p: string) => Promise<void>;
      readClipboardFiles: () => Promise<string[]>;
      stageTempFileCopy: (opts: {
        suggestedName: string;
        bytes: Uint8Array;
        sourceLabel?: string;
        copyToClipboard?: boolean;
        openWithSystem?: boolean;
      }) => Promise<{ tempPath: string }>;
      trashLocalItem: (p: string) => Promise<{ ok: boolean; error?: string }>;
    };

    expect(typeof api.readClipboardFiles).toBe("function");
    expect(typeof api.stageTempFileCopy).toBe("function");
    expect(typeof api.trashLocalItem).toBe("function");

    const dir = makeTmpDir("syn-1b-ipc-");
    const subDir = path.join(dir, "my-folder");
    const file = path.join(dir, "item.txt");
    fs.mkdirSync(subDir);
    fs.writeFileSync(file, "content");

    // copyFile supports directories as well as files
    await api.copyFile(subDir);
    expect(await api.readClipboardFiles()).toEqual([subDir]);

    // stageTempFileCopy through preload -> main IPC
    const staged = await api.stageTempFileCopy({
      suggestedName: "photo.png",
      bytes: new Uint8Array([5, 6]),
      sourceLabel: "Remote",
      copyToClipboard: true,
      openWithSystem: true,
    });
    expect(fs.existsSync(staged.tempPath)).toBe(true);
    expect(ipcMock.openPath).toHaveBeenCalledWith(staged.tempPath);
    expect(await api.readClipboardFiles()).toEqual([staged.tempPath]);
    fs.rmSync(path.dirname(staged.tempPath), { recursive: true, force: true });

    // trashLocalItem success & failure return shape
    expect(await api.trashLocalItem(file)).toEqual({ ok: true });
    expect(ipcMock.trashItem).toHaveBeenCalledWith(file);

    ipcMock.trashItem.mockRejectedValueOnce(new Error("recycle bin unavailable"));
    expect(await api.trashLocalItem(file)).toEqual({ ok: false, error: "recycle bin unavailable" });

    // Untrusted caller still rejects
    ipcMock.trusted.mockImplementationOnce(() => {
      throw new Error("untrusted");
    });
    await expect(api.trashLocalItem(file)).rejects.toThrow("untrusted");
  });
});
