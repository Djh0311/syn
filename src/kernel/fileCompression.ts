import { createHash } from "node:crypto";
import { extname } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

const gzipAsync = promisify(gzip);
const compressed = new Set("mp4 mov webm mkv avi png jpg jpeg webp gif avif heic ico mp3 m4a aac ogg opus flac wav zip gz tgz bz2 xz zst 7z rar dmg exe msi pdf docx xlsx pptx odt ods odp woff woff2".split(" "));
const textual = new Set("txt text md markdown mdx rst log json jsonl ndjson svg csv tsv html htm css scss sass less js jsx ts tsx mjs cjs map vue svelte xml sql yaml yml toml ini conf config env sh bash zsh fish ps1 bat c h cpp hpp cc cs java py rb go rs swift kt kts php r lua pl tex doc rtf".split(" "));

function acceptsGzip(value = "") {
  const encodings = value.toLowerCase().split(",").map((part) => {
    const [name, ...params] = part.trim().split(";");
    const quality = params.find((p) => p.trim().startsWith("q="));
    return { name, q: quality ? Number(quality.trim().slice(2)) : 1 };
  });
  return ((encodings.find((e) => e.name === "gzip") ?? encodings.find((e) => e.name === "*"))?.q ?? 0) > 0;
}

/** Integrity and length always describe the original bytes, including compressed chunks. */
export async function compressFileResponse(bytes: Buffer, filePath: string, mimeType: string, acceptEncoding?: string) {
  const headers: Record<string, string | number> = {
    "content-type": mimeType, "content-length": bytes.length,
    "x-syn-sha256": createHash("sha256").update(bytes).digest("hex"),
    "x-syn-transfer-cap": "parallel-v1", "x-syn-raw-length": bytes.length,
  };
  const ext = extname(filePath).slice(1).toLowerCase();
  const eligible = !compressed.has(ext) && (textual.has(ext) || /^(?:text\/|application\/(?:[\w.-]+\+)?(?:json|xml)|application\/(?:javascript|sql|yaml|toml)|image\/svg\+xml)/i.test(mimeType));
  if (bytes.length >= 1024 && eligible) {
    headers.vary = "Accept-Encoding";
    if (acceptsGzip(acceptEncoding)) {
      const body = await gzipAsync(bytes);
      if (body.length < bytes.length) {
        headers["content-encoding"] = "gzip";
        headers["content-length"] = body.length;
        return { body, headers };
      }
    }
  }
  return { body: bytes, headers };
}
