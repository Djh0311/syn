import type { IBuffer, IBufferLine, ITheme } from "@xterm/xterm";

export function terminalTheme(light: boolean): ITheme {
  const colors = light
    ? [
        "#353535",
        "#a62032",
        "#236326",
        "#855600",
        "#2454a0",
        "#88348c",
        "#13646f",
        "#d5d7da",
        "#60646b",
        "#bc3346",
        "#317437",
        "#926404",
        "#3568b5",
        "#98449d",
        "#257983",
        "#ffffff",
      ]
    : [
        "#23262b",
        "#e57480",
        "#8cca83",
        "#e3bb73",
        "#84adf2",
        "#c695db",
        "#73c4c9",
        "#dde0e4",
        "#828995",
        "#ff909e",
        "#a5e49a",
        "#ffdb94",
        "#a4c7ff",
        "#e5b4f3",
        "#93e3ea",
        "#ffffff",
      ];
  const keys = [
    "black",
    "red",
    "green",
    "yellow",
    "blue",
    "magenta",
    "cyan",
    "white",
    "brightBlack",
    "brightRed",
    "brightGreen",
    "brightYellow",
    "brightBlue",
    "brightMagenta",
    "brightCyan",
    "brightWhite",
  ];
  return {
    ...Object.fromEntries(keys.map((k, i) => [k, colors[i]])),
    background: light ? "#fafafa" : "#141414",
    foreground: light ? "#202020" : "#dddddd",
    cursor: light ? "#171717" : "#ededed",
  };
}

// xterm uses display cells while RegExp indices count UTF-16 code units.
export function lineColumns(line: IBufferLine) {
  const columns: number[] = [];
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    if (!cell || !cell.getWidth()) continue;
    for (let i = 0; i < (cell.getChars() || " ").length; i++) columns.push(x);
  }
  columns.push(line.length);
  return columns;
}
export function terminalLinks(text: string) {
  const token =
    /https?:\/\/[^\s<>"']+|(?:[A-Za-z]:)?(?:[.~/\\]|[\p{L}\p{N}_@.-])+\.[\p{L}\p{N}_-]+(?::\d+(?::\d+)?)?/giu;
  return Array.from(text.matchAll(token), (m) => ({
    start: m.index,
    text: m[0].replace(/[.,;)\]]+$/, ""),
  }));
}

export function projectRelativePath(location: string, root?: string) {
  const path = location.replace(/:\d+(?::\d+)?$/, "").replaceAll("\\", "/");
  const base = root?.replaceAll("\\", "/").replace(/\/$/, "") + "/";
  const windows = /^[a-z]:\//i.test(path);
  const within =
    root && (windows ? path.toLowerCase().startsWith(base.toLowerCase()) : path.startsWith(base));
  const relative = within ? path.slice(base.length) : path.replace(/^\.\//, "");
  if ((windows && !within) || relative.startsWith("/") || relative.split("/").includes(".."))
    return;
  return relative;
}

export function wrappedTerminalLinks(buffer: IBuffer, y: number) {
  let first = y - 1;
  while (first > 0 && buffer.getLine(first)?.isWrapped) first--;
  let text = "";
  const positions: { x: number; y: number; endX: number }[] = [];
  for (let row = first; row < buffer.length; row++) {
    const line = buffer.getLine(row);
    if (!line || (row !== first && !line.isWrapped)) break;
    const part = line.translateToString(!buffer.getLine(row + 1)?.isWrapped);
    const cols = lineColumns(line);
    for (let i = 0; i < part.length; i++) {
      const cell = cols[i];
      positions.push({
        x: cell + 1,
        y: row + 1,
        endX: cell + (line.getCell(cell)?.getWidth() || 1),
      });
    }
    text += part;
  }
  return terminalLinks(text).flatMap((link) => {
    const start = positions[link.start],
      end = positions[link.start + link.text.length - 1];
    return start.y <= y && end.y >= y
      ? [
          {
            text: link.text,
            range: { start: { x: start.x, y: start.y }, end: { x: end.endX, y: end.y } },
          },
        ]
      : [];
  });
}
