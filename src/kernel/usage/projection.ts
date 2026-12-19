// Walk JSONL without decoding skipped values (especially message content and tool arguments).
// The selection tree permits only scalar metadata at named paths.
export type Selection = { [field: string]: true | Selection | [Selection] };
export interface Metadata {
  [key: string]: string | number | Metadata | Metadata[] | undefined;
}
export function project(line: string, selection: Selection): Metadata | undefined {
  let i = 0;
  const space = () => {
    while (i < line.length && /\s/.test(line[i])) i++;
  };
  const stringEnd = () => {
    for (;;) {
      const quote = line.indexOf('"', i);
      if (quote < 0) throw Error();
      i = quote + 1;
      let slash = quote;
      while (line[slash - 1] === "\\") slash--;
      if ((quote - slash) % 2 === 0) return;
    }
  };
  function value(
    sel?: true | Selection | [Selection],
    depth = 0,
  ): Metadata | Metadata[] | number | string | undefined {
    if (depth > 128) throw Error();
    space();
    const start = i,
      c = line[i++];
    if (c === '"') {
      stringEnd();
      if (sel === true && i - start <= 8192) return JSON.parse(line.slice(start, i));
    } else if (c === "{" || c === "[") {
      const end = c === "{" ? "}" : "]";
      const obj: Metadata | undefined =
        c === "{" && sel && sel !== true && !Array.isArray(sel) ? Object.create(null) : undefined;
      const list: Metadata[] | undefined = c === "[" && Array.isArray(sel) ? [] : undefined;
      space();
      if (line[i] !== end)
        for (;;) {
          let key: string | undefined;
          if (c === "{") {
            if (line[i++] !== '"') throw Error();
            const from = i;
            stringEnd();
            if (obj && i - from < 80) key = line.slice(from, i - 1);
            space();
            if (line[i++] !== ":") throw Error();
          }
          const selected =
            Array.isArray(sel) && list
              ? sel[0]
              : key && sel && sel !== true && !Array.isArray(sel) && Object.hasOwn(sel, key)
                ? sel[key]
                : undefined;
          const parsed = value(selected, depth + 1);
          if (list && parsed && typeof parsed === "object" && !Array.isArray(parsed))
            list.push(parsed);
          if (obj && key && parsed !== undefined) obj[key] = parsed;
          space();
          if (line[i] === end) break;
          if (line[i++] !== ",") throw Error();
          space();
        }
      i++;
      return obj ?? list;
    } else {
      const token = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
      token.lastIndex = start;
      const match = token.exec(line);
      if (!match) throw Error();
      i = token.lastIndex;
      if (sel === true && Number.isFinite(Number(match[0]))) return Number(match[0]);
    }
  }
  try {
    const result = value(selection);
    space();
    return i === line.length && typeof result === "object" && !Array.isArray(result)
      ? result
      : undefined;
  } catch {
    return;
  }
}
