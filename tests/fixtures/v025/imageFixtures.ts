import path from "node:path";
import { pathToFileURL } from "node:url";

export function pngBytes() {
  return Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
}

export function imageCases(project: string) {
  const relative = "media/pixel.png";
  const absolute = path.join(project, relative);
  const image = { type: "image", mimeType: "image/png", data: pngBytes().toString("base64") } as const;
  return {
    files: [relative, "one/collision.png", "two/collision.png"],
    outsideFile: path.resolve(project, "../outside.png"),
    local: ["\`" + relative + "\`", "[open](" + relative + ")", absolute, pathToFileURL(absolute).href, "![pixel](" + relative + ")"],
    native: [[{ type: "text", text: "A" }, image, { type: "text", text: "B" }], [image]],
    remote: "![external](https://fixture.invalid/pixel.png)",
    rejected: [
      { reason: "outside", text: "![out](../outside.png)" },
      { reason: "ambiguous", text: "\`collision.png\`" },
      { reason: "missing", text: "![missing](media/missing.png)" },
      { reason: "unsafe", text: "[open](javascript:alert%281%29)" },
    ],
  };
}

export const droppedPdf = { type:"user", threadId:"fixture", itemId:"pdf", createdAt:"2026-01-01T00:00:00Z", text:"请读 report.pdf", attachments:[{name:"report.pdf",relPath:".syn/attachments/report.pdf",mimeType:"application/pdf"}] } as const;
