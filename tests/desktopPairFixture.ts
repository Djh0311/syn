import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { buildDesktopPairManifest } from "../src/shared/desktopUpgrade";

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export const sha256File = (file: string) => sha256(fs.readFileSync(file));

/**
 * Produces a valid Chromium Pickle + Electron ASAR binary buffer with optional per-file SHA-256 integrity.
 */
export function buildSyntheticAsar(
  entries: Record<string, string | Buffer>,
  opts: { includeIntegrity?: boolean } = {},
): Buffer {
  const includeIntegrity = opts.includeIntegrity !== false;
  const payloadParts: Buffer[] = [];
  let offset = 0;
  const rootFiles: Record<string, unknown> = {};

  for (const [relPath, raw] of Object.entries(entries)) {
    const content = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
    const segments = relPath.split("/").filter(Boolean);
    let cursor = rootFiles;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      if (!cursor[seg]) cursor[seg] = { files: {} };
      cursor = (cursor[seg] as { files: Record<string, unknown> }).files;
    }
    const leaf = segments[segments.length - 1];
    const hash = sha256(content);
    cursor[leaf] = {
      size: content.length,
      offset: String(offset),
      ...(includeIntegrity
        ? { integrity: { algorithm: "SHA256", hash, blockSize: 4194304, blocks: [hash] } }
        : {}),
    };
    payloadParts.push(content);
    offset += content.length;
  }

  const headerJson = Buffer.from(JSON.stringify({ files: rootFiles }), "utf8");
  const headerPicklePayloadSize = 4 + headerJson.length;
  const paddedPayloadSize = Math.ceil(headerPicklePayloadSize / 4) * 4;
  const headerSize = 4 + paddedPayloadSize;

  const headerBuf = Buffer.alloc(8 + headerSize);
  headerBuf.writeUInt32LE(4, 0);
  headerBuf.writeUInt32LE(headerSize, 4);
  headerBuf.writeUInt32LE(headerPicklePayloadSize, 8);
  headerBuf.writeUInt32LE(headerJson.length, 12);
  headerJson.copy(headerBuf, 16);

  return Buffer.concat([headerBuf, ...payloadParts]);
}

export function writeDesktopBundle(
  dir: string,
  version: string,
  opts: {
    exeName?: string;
    includeExe?: boolean;
    includeAsar?: boolean;
    includeUnpacked?: boolean;
    includeBootApp?: boolean;
    writeManifest?: boolean;
  } = {},
) {
  const exeName = opts.exeName ?? "syn-v2.exe";
  fs.mkdirSync(dir, { recursive: true });
  if (opts.includeExe !== false) {
    fs.writeFileSync(path.join(dir, exeName), Buffer.from(`MZ-SYN-EXE-${version}-${"X".repeat(64)}`), { mode: 0o755 });
  }
  if (opts.includeAsar !== false) {
    const resourcesDir = path.join(dir, "resources");
    fs.mkdirSync(resourcesDir, { recursive: true });
    const asar = buildSyntheticAsar({
      "package.json": JSON.stringify({ name: "syn-v2", version }),
      "dist/main/main.cjs": `// syn main ${version}`,
      "dist/renderer/index.html": `<!doctype html><title>Syn ${version}</title>`,
    });
    fs.writeFileSync(path.join(resourcesDir, "app.asar"), asar);
  }
  if (opts.includeUnpacked) {
    const unpackedDir = path.join(dir, "resources", "app.asar.unpacked", "native");
    fs.mkdirSync(unpackedDir, { recursive: true });
    fs.writeFileSync(path.join(unpackedDir, "addon.txt"), `unpacked-payload-${version}`);
  }
  if (opts.includeBootApp) {
    const bootDir = path.join(dir, "resources", "app");
    fs.mkdirSync(bootDir, { recursive: true });
    fs.writeFileSync(path.join(bootDir, "package.json"), JSON.stringify({ name: "syn-v2", version, main: "boot.cjs" }));
    fs.writeFileSync(path.join(bootDir, "boot.cjs"), `// external boot shim ${version}\n`);
  }
  if (opts.writeManifest) {
    const manifest = buildDesktopPairManifest(dir, { version, exeRelPath: exeName });
    fs.writeFileSync(path.join(dir, "desktop-pair-manifest.json"), JSON.stringify(manifest, null, 2));
  }
}
