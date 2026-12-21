import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { MessageContext } from "./markdownContext";
import { MermaidDiagram } from "./MermaidDiagram";

export function stabilizeStreamingMarkdown(text: string, isStreaming = false) {
  if (!isStreaming) return text;
  // During token streaming a closing fence often arrives one backtick at a time on its own line.
  // Only strip partial backticks at line start (never strip the closing backtick of inline code!).
  let stable = text
    .replace(/\r\n?/g, "\n")
    .replace(/(?:^|\n)`{1,2}$/, (match) => (match.startsWith("\n") ? "\n" : ""));
  const fences = stable.match(/^```[^\n]*$/gm) ?? [];
  if (fences.length % 2 === 1) stable += "\n```";
  return stable;
}

type TokenKind = "kw" | "str" | "num" | "com" | "fn" | "type" | "op" | "prop";
const languageNames: Record<string, string> = {
  ts: "typescript", tsx: "typescript", typescript: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", javascript: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", python: "python", bash: "bash", sh: "bash", shell: "bash", zsh: "bash",
  json: "json", jsonc: "json", sql: "sql", css: "css", html: "html", xml: "xml",
  mermaid: "mermaid",
};

export function canonicalLanguage(raw?: string) {
  const key = (raw ?? "").trim().toLowerCase().replace(/^language-/, "");
  return languageNames[key] ?? "text";
}

const keywordSets: Record<string, string> = {
  typescript: "const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|implements|interface|type|enum|import|from|export|default|async|await|try|catch|finally|throw|typeof|instanceof|in|of|null|undefined|true|false|this|super|readonly|public|private|protected|static|abstract|as|satisfies|keyof",
  javascript: "const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|import|from|export|default|async|await|try|catch|finally|throw|typeof|instanceof|in|of|null|undefined|true|false|this|super|static|get|set",
  python: "and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield|True|False|None",
  bash: "if|then|else|elif|fi|for|while|until|do|done|case|esac|function|in|select|time|coproc|echo|cd|export|local|readonly|return|exit|set|shift|source|alias|unalias|test|eval|exec|trap|umask|wait",
  sql: "select|from|where|join|left|right|inner|outer|on|group|by|order|having|insert|into|values|update|set|delete|create|table|alter|drop|index|view|as|and|or|not|null|is|in|like|limit|offset|union|all|distinct|case|when|then|else|end|primary|key|foreign|references",
};
const tokenPatternCache = new Map<string, RegExp>();
const jsonTokenRe = /(?<str>"(?:\\.|[^"\\\n])*"(?:\s*:)?)|(?<num>\b-?\d+(?:\.\d+)?(?:e[+-]?\d+)?\b)|(?<kw>\b(?:true|false|null)\b)/gim;
const markupTokenRe = /(?<com><!--[\s\S]*?-->|\/\*[\s\S]*?\*\/)|(?<str>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(?<kw>\/?[a-zA-Z][\w:-]*(?=\s|>|\/)|\b(?:important|inherit|initial|unset)\b)|(?<num>\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|s|ms)?\b)|(?<prop>[a-zA-Z-]+(?=\s*:))|(?<op>[{}()[\]:;,.#>@+*~=-])/gm;

function tokenPattern(language: string) {
  const cached = tokenPatternCache.get(language);
  if (cached) return cached;
  const kw = keywordSets[language];
  const comment = language === "python" || language === "bash" ? "#[^\\n]*" : language === "sql" ? "--[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/" : "\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/";
  const str = language === "python"
    ? "(?:'''[\\s\\S]*?'''|\"\"\"[\\s\\S]*?\"\"\"|'(?:\\\\.|[^'\\\\\\n])*'|\"(?:\\\\.|[^\"\\\\\\n])*\")"
    : "'(?:\\\\.|[^'\\\\\\n])*'|\"(?:\\\\.|[^\"\\\\\\n])*\"|`(?:\\\\.|[^`\\\\])*`";
  const parts: readonly (readonly [TokenKind, string])[] = [
    ["com", comment],
    ["str", str],
    ["num", "\\b(?:0x[\\da-fA-F]+|\\d+(?:_\\d+)*(?:\\.\\d+(?:_\\d+)*)?(?:e[+-]?\\d+)?)\\b"],
    ...(kw ? [["kw", `\\b(?:${kw})\\b`] as const] : []),
    ...((language === "typescript" || language === "javascript") ? [["type", "\\b[A-Z][A-Za-z0-9_$]*\\b"] as const] : []),
    ["fn", "\\b[a-zA-Z_$][\\w$]*(?=\\s*\\()"],
    ["prop", "(?<=\\.)[a-zA-Z_$][\\w$]*"],
    ["op", "=>|===|!==|==|!=|<=|>=|&&|\\|\\||[+*\\/%=<>!?:&|^-]"],
  ];
  const re = new RegExp(parts.map(([name, source]) => `(?<${name}>${source})`).join("|"), "gm");
  tokenPatternCache.set(language, re);
  return re;
}

const highlightCache = new Map<string, ReactNode[]>();
const MAX_HIGHLIGHT_CACHE = 256;

export function highlightCode(code: string, language: string): ReactNode[] {
  const canonical = canonicalLanguage(language);
  const cacheKey = code.length <= 4000 ? `${canonical}\0${code}` : "";
  if (cacheKey) {
    const cached = highlightCache.get(cacheKey);
    if (cached) return cached;
  }
  let result: ReactNode[];
  if (canonical === "json") result = renderTokens(code, jsonTokenRe);
  else if (canonical === "css" || canonical === "html" || canonical === "xml") result = renderTokens(code, markupTokenRe);
  else if (!(canonical in keywordSets)) result = [code];
  else result = renderTokens(code, tokenPattern(canonical));
  if (cacheKey) {
    if (highlightCache.size >= MAX_HIGHLIGHT_CACHE) {
      highlightCache.delete(highlightCache.keys().next().value!);
    }
    highlightCache.set(cacheKey, result);
  }
  return result;
}

function renderTokens(code: string, re: RegExp): ReactNode[] {
  re.lastIndex = 0;
  const out: ReactNode[] = [];
  let last = 0;
  let index = 0;
  for (const match of code.matchAll(re)) {
    const at = match.index ?? 0;
    if (at > last) out.push(code.slice(last, at));
    const groups = match.groups;
    let kind: TokenKind = "kw";
    if (groups) {
      for (const key in groups) {
        if (groups[key] !== undefined) {
          kind = key as TokenKind;
          break;
        }
      }
    }
    out.push(<span key={`${at}-${index++}`} className={`tok-${kind}`}>{match[0]}</span>);
    last = at + match[0].length;
  }
  if (last < code.length) out.push(code.slice(last));
  return out;
}

function textContentOf(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContentOf).join("");
  if (typeof node === "object" && "props" in node) return textContentOf((node as { props: { children?: ReactNode } }).props.children);
  return "";
}

export function CopyCodeButton({ raw, label = "复制", ariaLabel = "复制代码" }: { raw: string; label?: string; ariaLabel?: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);
  return (
    <button
      className="markdown-code-copy"
      type="button"
      aria-label={ariaLabel}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(raw);
          setCopied(true);
          if (timerRef.current) clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => setCopied(false), 1800);
        } catch {
          toast.error("复制失败");
        }
      }}
    >
      {copied ? "✓ 已复制" : label}
    </button>
  );
}

function normalizeMermaidComparison(source: string): string {
  return source
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .trim();
}

export function CodeBlockView({ raw, language, streamingMermaidSource }: { raw: string; language: string; streamingMermaidSource?: string }) {
  const { streamingMermaidSource: contextStreamingMermaidSource } = useContext(MessageContext);
  const activeStreamingMermaidSource = streamingMermaidSource ?? contextStreamingMermaidSource;
  if (language === "mermaid") {
    const normalizedRaw = normalizeMermaidComparison(raw);
    return (
      <MermaidDiagram
        raw={raw}
        streamingPending={
          activeStreamingMermaidSource !== undefined &&
          normalizedRaw === normalizeMermaidComparison(activeStreamingMermaidSource)
        }
        copyButton={<CopyCodeButton raw={raw} label="复制源码" ariaLabel="复制源码" />}
      />
    );
  }
  const display = raw.replace(/\n$/, "");
  const highlighted = highlightCode(display, language);
  return (
    <div className="markdown-code-block min-w-0 max-w-full" data-language={language}>
      <div className="markdown-code-header">
        <span className="markdown-code-language">{language}</span>
        <CopyCodeButton raw={raw} />
      </div>
      <pre className="min-w-0 max-w-full whitespace-pre-wrap break-words overflow-x-hidden">
        <code className={language === "text" ? undefined : `language-${language}`}>{highlighted}</code>
      </pre>
    </div>
  );
}

export function CopyCode({ children, streamingMermaidSource }: { children?: ReactNode; streamingMermaidSource?: string }) {
  const child = Array.isArray(children) ? children[0] : children;
  const props = typeof child === "object" && child && "props" in child ? (child as { props: { className?: string; children?: ReactNode } }).props : undefined;
  const language = canonicalLanguage(props?.className?.split(/\s+/).find((part) => part.startsWith("language-")));
  const raw = textContentOf(props?.children ?? children);
  return <CodeBlockView raw={raw} language={language} streamingMermaidSource={streamingMermaidSource} />;
}
