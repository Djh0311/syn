import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { crc32, inflateRawSync } from "node:zlib";

const run = promisify(execFile);
const options = { timeout: 60_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, TAR_OPTIONS: "", COPYFILE_DISABLE: "1" } };

function memberPath(raw: string) {
  const name = raw.replace(/^(?:\.\/)+/, "").replace(/\/$/, "");
  if (!name || /[\p{Cc}:\\]/u.test(name) || name.split("/").some(part =>
    !part || /[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)))
    throw Error("归档成员路径越界或不安全: " + raw);
  return name;
}

function checkMembers(entries: { name: string; link?: string }[]) {
  const links = new Set<string>();
  for (const { name, link } of entries) {
    if (link === undefined) continue;
    // Framework links may point to a sibling, never through a parent or another extraction root.
    if (!name.includes("/") || !link || link.startsWith("/") || /[\p{Cc}:\\]/u.test(link) ||
        link.split("/").some(p => p === ".." || p.trimEnd().endsWith("..")))
      throw Error("归档软链目标不安全: " + name);
    links.add(name.normalize("NFC").toLowerCase());
  }
  for (const { name, link } of entries) {
    const parts = name.normalize("NFC").toLowerCase().split("/");
    if (link !== undefined) parts.pop();
    while (parts.length) {
      if (links.has(parts.join("/"))) throw Error("禁止通过软链写入归档成员: " + name);
      parts.pop();
    }
  }
}

async function unpackTar(file: string, dir: string) {
  const names = (await run("tar", ["-tzf", file], options)).stdout.trimEnd().split(/\r?\n/);
  const details = (await run("tar", ["-tvzf", file], options)).stdout.trimEnd().split(/\r?\n/);
  if (names.length !== details.length) throw Error("归档成员列表不一致");
  checkMembers(names.map((raw, i) => {
    const line = details[i];
    const name = memberPath(raw);
    if (line.startsWith("l")) {
      const marker = raw + " -> ";
      const start = line.indexOf(marker);
      if (start < 0) throw Error("无法核验归档软链");
      return { name, link: line.slice(start + marker.length) };
    }
    if (!/^[-d]/.test(line) || !line.endsWith(raw)) throw Error("不允许归档硬链接、设备或特殊文件: " + name);
    return { name };
  }));
  await run("tar", ["-xzf", file, "-C", dir], options);
}

// Use the same names and offsets for validation and extraction. No shell,
// platform-dependent decoding or second ZIP parser sees untrusted paths.
function unpackZip(file: string, dir: string) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const read = (offset: number, length: number) => {
      if (offset < 0 || offset + length > size) throw Error("ZIP 文件越界");
      const bytes = Buffer.alloc(length);
      if (fs.readSync(fd, bytes, 0, length, offset) !== length) throw Error("ZIP 文件不完整");
      return bytes;
    };
    const tail = read(Math.max(0, size - 65557), Math.min(size, 65557));
    const end = tail.lastIndexOf(Buffer.from([80, 75, 5, 6]));
    if (end < 0 || end + 22 + tail.readUInt16LE(end + 20) !== tail.length) throw Error("ZIP 目录无效");
    let offset = tail.readUInt32LE(end + 16);
    const count = tail.readUInt16LE(end + 10);
    const entries = [];
    for (let i = 0; i < count; i++) {
      const h = read(offset, 46);
      const method = h.readUInt16LE(10);
      const mode = h.readUInt16LE(40);
      const type = mode & 0xf000;
      if (h.readUInt32LE(0) !== 0x02014b50 || h[8] & 1 || ![0, 8].includes(method) ||
          ![0, 0x4000, 0x8000, 0xa000].includes(type)) throw Error("不支持的 ZIP 成员");
      const raw = read(offset + 46, h.readUInt16LE(28));
      offset += 46 + raw.length + h.readUInt16LE(30) + h.readUInt16LE(32);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
      const name = memberPath(text);
      const local = h.readUInt32LE(42);
      const header = read(local, 30);
      if (header.readUInt32LE(0) !== 0x04034b50 || !raw.equals(read(local + 30, header.readUInt16LE(26))))
        throw Error("ZIP 本地路径与目录不符");
      const start = local + 30 + raw.length + header.readUInt16LE(28);
      const content = () => {
        const packed = read(start, h.readUInt32LE(20));
        const length = h.readUInt32LE(24);
        const data = method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: Math.max(1, length) });
        if (data.length !== length || crc32(data) !== h.readUInt32LE(16)) throw Error("ZIP 成员校验失败");
        return data;
      };
      const link = type === 0xa000 ? content().toString("utf8") : undefined;
      entries.push({ name, link, content, directory: type === 0x4000 || text.endsWith("/"), mode });
    }
    checkMembers(entries);
    for (const item of entries) {
      const target = path.join(dir, item.name);
      fs.mkdirSync(item.directory ? target : path.dirname(target), { recursive: true });
      if (!item.directory && item.link === undefined)
        fs.writeFileSync(target, item.content(), { flag: "wx", mode: item.mode & 0o111 ? 0o755 : 0o644 });
    }
    for (const item of entries) if (item.link !== undefined) fs.symlinkSync(item.link, path.join(dir, item.name));
  } finally {
    fs.closeSync(fd);
  }
}

export async function extractVerifiedArchive(file: string, root: string, kind: "gzip" | "zip") {
  const tmp = fs.mkdtempSync(path.join(root, ".extract-"));
  try {
    if (kind === "gzip") await unpackTar(file, tmp);
    else unpackZip(file, tmp);
    for (const name of fs.readdirSync(tmp)) {
      const from = path.join(tmp, name);
      const to = path.join(root, name);
      if (path.resolve(to) === path.resolve(file) || to === tmp || fs.lstatSync(from).isSymbolicLink())
        throw Error("归档根目录冲突");
      const existing = fs.lstatSync(to, { throwIfNoEntry: false });
      if (existing && (!existing.isDirectory() || !fs.lstatSync(from).isDirectory())) throw Error("暂存路径冲突");
      const old = existing ? fs.mkdtempSync(path.join(root, ".previous-")) : undefined;
      if (old) fs.renameSync(to, path.join(old, name));
      try { fs.renameSync(from, to); }
      catch (error) {
        if (old) fs.renameSync(path.join(old, name), to);
        throw error;
      }
      if (old) fs.rmSync(old, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
