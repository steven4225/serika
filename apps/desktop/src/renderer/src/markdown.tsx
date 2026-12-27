import React, { Children, cloneElement, isValidElement, memo, useRef, useState, type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

type CodeTokenKind = "plain" | "comment" | "string" | "keyword" | "number" | "property" | "diff-add" | "diff-del" | "diff-hunk";
type CalloutKind = "note" | "tip" | "important" | "warning" | "caution";

const CALLOUT_LABELS: Record<CalloutKind, string> = {
  note: "说明",
  tip: "提示",
  important: "重要",
  warning: "注意",
  caution: "警示",
};

const CALLOUT_PATTERN = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n|$)/i;

const LANGUAGE_LABELS: Record<string, string> = {
  ts: "TypeScript", tsx: "TSX", typescript: "TypeScript", js: "JavaScript", jsx: "JSX", javascript: "JavaScript", mjs: "JavaScript", cjs: "JavaScript",
  json: "JSON", jsonc: "JSON", sh: "Shell", bash: "Bash", zsh: "Zsh", shell: "Shell", py: "Python", python: "Python",
  css: "CSS", scss: "SCSS", html: "HTML", xml: "XML", svg: "SVG", sql: "SQL", yaml: "YAML", yml: "YAML", toml: "TOML",
  rs: "Rust", rust: "Rust", go: "Go", md: "Markdown", markdown: "Markdown", diff: "Diff", patch: "Diff",
};

const KEYWORDS: Record<string, ReadonlySet<string>> = {
  js: new Set(["async", "await", "break", "case", "catch", "class", "const", "continue", "default", "delete", "else", "enum", "export", "extends", "false", "finally", "for", "from", "function", "if", "implements", "import", "in", "instanceof", "interface", "let", "new", "null", "of", "private", "protected", "public", "readonly", "return", "static", "super", "switch", "this", "throw", "true", "try", "type", "typeof", "undefined", "var", "void", "while", "as"]),
  py: new Set(["and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif", "else", "except", "False", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "None", "nonlocal", "not", "or", "pass", "raise", "return", "True", "try", "while", "with", "yield"]),
  sh: new Set(["if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "case", "esac", "function", "return", "export", "local", "set", "unset", "true", "false"]),
  sql: new Set(["SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE", "TABLE", "INDEX", "DROP", "ALTER", "JOIN", "LEFT", "RIGHT", "INNER", "ON", "GROUP", "BY", "ORDER", "LIMIT", "AS", "AND", "OR", "NOT", "NULL", "TRUE", "FALSE"]),
  rust: new Set(["as", "async", "await", "break", "const", "continue", "crate", "else", "enum", "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type", "unsafe", "use", "where", "while"]),
  go: new Set(["break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "for", "func", "go", "goto", "if", "import", "interface", "map", "nil", "package", "range", "return", "select", "struct", "switch", "true", "false", "type", "var"]),
  json: new Set(["true", "false", "null"]),
};

export const languageFromClassName = (className: string | undefined) => /(?:^|\s)language-([a-z0-9_-]+)/i.exec(className ?? "")?.[1]?.toLowerCase() ?? "";
export const languageDisplayName = (language: string) => !language ? "代码" : LANGUAGE_LABELS[language] ?? language.toUpperCase();

function keywordFamily(language: string) {
  if (["ts", "tsx", "typescript", "js", "jsx", "javascript", "mjs", "cjs"].includes(language)) return { words: KEYWORDS.js!, hashComment: false, slashComment: true };
  if (["py", "python"].includes(language)) return { words: KEYWORDS.py!, hashComment: true, slashComment: false };
  if (["sh", "bash", "zsh", "shell"].includes(language)) return { words: KEYWORDS.sh!, hashComment: true, slashComment: false };
  if (["json", "jsonc"].includes(language)) return { words: KEYWORDS.json!, hashComment: false, slashComment: language === "jsonc", isJson: true };
  if (language === "sql") return { words: KEYWORDS.sql!, hashComment: false, slashComment: false, sqlCaseInsensitive: true };
  if (["rs", "rust"].includes(language)) return { words: KEYWORDS.rust!, hashComment: false, slashComment: true };
  return language === "go" ? { words: KEYWORDS.go!, hashComment: false, slashComment: true } : null;
}

function tokenizeDiff(source: string): { kind: CodeTokenKind; text: string }[] {
  const tokens: { kind: CodeTokenKind; text: string }[] = [];
  let offset = 0;
  while (offset < source.length) {
    const nl = source.indexOf("\n", offset);
    const end = nl === -1 ? source.length : nl + 1;
    const line = source.slice(offset, end);
    let kind: CodeTokenKind = "plain";
    if (line.startsWith("@@")) kind = "diff-hunk";
    else if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("diff --git") || line.startsWith("index ")) kind = "comment";
    else if (line.startsWith("+")) kind = "diff-add";
    else if (line.startsWith("-")) kind = "diff-del";
    tokens.push({ kind, text: line });
    offset = end;
  }
  return tokens;
}

export function tokenizeCode(source: string, language: string): { kind: CodeTokenKind; text: string }[] {
  if (!source) return [];
  if (language === "diff" || language === "patch") return tokenizeDiff(source);
  const family = keywordFamily(language);
  if (!family) return [{ kind: "plain", text: source }];
  const pattern = family.slashComment
    ? /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b/g
    : family.hashComment
      ? /#[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b/g
      : /--[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b/g;
  const tokens: { kind: CodeTokenKind; text: string }[] = [];
  let cursor = 0;
  for (const match of source.matchAll(pattern)) {
    const start = match.index ?? 0;
    const text = match[0];
    if (start > cursor) tokens.push({ kind: "plain", text: source.slice(cursor, start) });
    let kind: CodeTokenKind = "plain";
    if (text.startsWith("//") || text.startsWith("/*") || text.startsWith("#") || text.startsWith("--")) kind = "comment";
    else if (text.startsWith('"') || text.startsWith("'") || text.startsWith("`")) {
      kind = family.isJson && source.slice(start + text.length).trimStart().startsWith(":") ? "property" : "string";
    } else if (/^\d/.test(text)) kind = "number";
    else if (family.words.has(family.sqlCaseInsensitive ? text.toUpperCase() : text)) kind = "keyword";
    tokens.push({ kind, text });
    cursor = start + text.length;
  }
  if (cursor < source.length) tokens.push({ kind: "plain", text: source.slice(cursor) });
  return tokens;
}

export function markdownUrl(url: string): string {
  if (url.startsWith("#")) return url;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? url : "";
  } catch {
    return "";
  }
}

function renderHighlightedChild(children: ReactNode): { label: string; node: ReactNode } {
  if (!isValidElement<{ className?: string; children?: ReactNode }>(children)) return { label: "代码", node: children };
  const language = languageFromClassName(children.props.className);
  const label = languageDisplayName(language);
  const raw = typeof children.props.children === "string" ? children.props.children : null;
  if (!raw || !language) return { label, node: children };
  const tokens = tokenizeCode(raw, language);
  if (tokens.length <= 1 && tokens[0]?.kind === "plain") return { label, node: children };
  return {
    label,
    node: React.cloneElement(children, undefined, tokens.map((token, index) => token.kind === "plain" ? token.text : <span key={index} className={`tok-${token.kind}`}>{token.text}</span>)),
  };
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const code = useRef<HTMLPreElement | null>(null);
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const { label, node } = renderHighlightedChild(children);
  return <div className="code-block">
    <div className="code-block-head">
      <span>{label}</span>
      <button type="button" onClick={() => void navigator.clipboard.writeText(code.current?.textContent ?? "").then(() => setCopied("copied"), () => setCopied("failed"))}>
        {copied === "copied" ? "已复制" : copied === "failed" ? "复制失败，重试" : "复制代码"}
      </button>
    </div>
    <pre ref={code}>{node}</pre>
  </div>;
}

export function parseMarkdownCallout(text: string): { kind: CalloutKind; label: string; rest: string } | null {
  const match = CALLOUT_PATTERN.exec(text);
  if (!match) return null;
  const kind = match[1]!.toLowerCase() as CalloutKind;
  return { kind, label: CALLOUT_LABELS[kind], rest: text.slice(match[0].length) };
}

function extractCallout(children: ReactNode): { kind: CalloutKind; label: string; body: ReactNode[] } | null {
  const items = Children.toArray(children);
  const firstIndex = items.findIndex((item) => typeof item !== "string" || item.trim() !== "");
  if (firstIndex === -1) return null;
  const first = items[firstIndex];
  if (!isValidElement<{ children?: ReactNode }>(first) || first.type !== "p") return null;

  const pChildren = Children.toArray(first.props.children);
  const firstText = pChildren[0];
  if (typeof firstText !== "string") return null;
  const callout = parseMarkdownCallout(firstText);
  if (!callout) return null;

  const remainingPChildren = callout.rest ? [callout.rest, ...pChildren.slice(1)] : pChildren.slice(1);
  const body = items.slice();
  if (remainingPChildren.length > 0) {
    body[firstIndex] = cloneElement(first, undefined, ...remainingPChildren);
  } else {
    body.splice(firstIndex, 1);
  }
  return { kind: callout.kind, label: callout.label, body };
}

export const MessageContent = memo(function MessageContent({ text }: { text: string }) {
  return <div className="message-content">
    <Markdown
      remarkPlugins={[remarkGfm]}
      skipHtml
      urlTransform={markdownUrl}
      components={{
        a: ({ children, href }) => href ? <a href={href} target={href.startsWith("#") ? undefined : "_blank"} rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
        img: ({ alt }) => <span className="media-placeholder">图片：{alt || "未显示（不会自动加载外部图片）"}</span>,
        table: ({ children }) => <div className="table-scroll"><table>{children}</table></div>,
        pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
        blockquote: ({ children }) => {
          const callout = extractCallout(children);
          if (!callout) return <blockquote className="md-quote">{children}</blockquote>;
          return <aside className={`md-callout md-callout-${callout.kind}`} role="note">
            <div className="md-callout-title">{callout.label}</div>
            <div className="md-callout-body">{callout.body}</div>
          </aside>;
        },
      }}
    >
      {text}
    </Markdown>
  </div>;
});
