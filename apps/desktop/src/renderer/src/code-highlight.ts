/** Zero-dependency pure-text syntax tokenizer for fenced markdown code blocks. */
export type CodeTokenKind = "plain" | "comment" | "string" | "keyword" | "number" | "property";
export interface CodeToken { kind: CodeTokenKind; text: string }

const LANGUAGE_LABELS: Record<string, string> = {
  ts: "TypeScript", tsx: "TSX", typescript: "TypeScript",
  js: "JavaScript", jsx: "JSX", javascript: "JavaScript", mjs: "JavaScript", cjs: "JavaScript",
  json: "JSON", jsonc: "JSON",
  sh: "Shell", bash: "Bash", zsh: "Zsh", shell: "Shell",
  py: "Python", python: "Python",
  css: "CSS", scss: "SCSS", html: "HTML", xml: "XML", svg: "SVG",
  sql: "SQL", yaml: "YAML", yml: "YAML", toml: "TOML",
  rs: "Rust", rust: "Rust", go: "Go", md: "Markdown", markdown: "Markdown", diff: "Diff",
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

export function languageFromClassName(className: string | undefined): string {
  const match = /(?:^|\s)language-([a-z0-9_-]+)/i.exec(className ?? "");
  return match?.[1]?.toLowerCase() ?? "";
}

export function languageDisplayName(language: string): string {
  if (!language) return "代码";
  return LANGUAGE_LABELS[language] ?? language.toUpperCase();
}

function keywordFamily(language: string): { words: ReadonlySet<string>; hashComment: boolean; slashComment: boolean; sqlCaseInsensitive?: boolean; isJson?: boolean } | null {
  if (["ts", "tsx", "typescript", "js", "jsx", "javascript", "mjs", "cjs"].includes(language)) return { words: KEYWORDS.js!, hashComment: false, slashComment: true };
  if (["py", "python"].includes(language)) return { words: KEYWORDS.py!, hashComment: true, slashComment: false };
  if (["sh", "bash", "zsh", "shell"].includes(language)) return { words: KEYWORDS.sh!, hashComment: true, slashComment: false };
  if (["json", "jsonc"].includes(language)) return { words: KEYWORDS.json!, hashComment: false, slashComment: language === "jsonc", isJson: true };
  if (language === "sql") return { words: KEYWORDS.sql!, hashComment: false, slashComment: false, sqlCaseInsensitive: true };
  if (["rs", "rust"].includes(language)) return { words: KEYWORDS.rust!, hashComment: false, slashComment: true };
  if (language === "go") return { words: KEYWORDS.go!, hashComment: false, slashComment: true };
  return null;
}

function isFollowedByColon(source: string, index: number): boolean {
  let cursor = index;
  while (cursor < source.length) {
    const code = source.charCodeAt(cursor);
    if (code === 32 || code === 9 || code === 10 || code === 13) { cursor += 1; continue; }
    return code === 58;
  }
  return false;
}

export function tokenizeCode(source: string, language: string): CodeToken[] {
  const family = keywordFamily(language);
  if (!family || !source) return source ? [{ kind: "plain", text: source }] : [];
  const pattern = family.slashComment
    ? /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b/g
    : family.hashComment
      ? /#[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b/g
      : /--[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b/g;

  const tokens: CodeToken[] = [];
  let cursor = 0;
  for (const match of source.matchAll(pattern)) {
    const start = match.index ?? 0;
    const text = match[0];
    if (start > cursor) tokens.push({ kind: "plain", text: source.slice(cursor, start) });
    let kind: CodeTokenKind = "plain";
    if (text.startsWith("//") || text.startsWith("/*") || text.startsWith("#") || text.startsWith("--")) kind = "comment";
    else if (text.startsWith('"') || text.startsWith("'") || text.startsWith("`")) {
      kind = family.isJson && isFollowedByColon(source, start + text.length) ? "property" : "string";
    } else if (/^\d/.test(text)) kind = "number";
    else if (family.words.has(family.sqlCaseInsensitive ? text.toUpperCase() : text)) kind = "keyword";
    tokens.push({ kind, text });
    cursor = start + text.length;
  }
  if (cursor < source.length) tokens.push({ kind: "plain", text: source.slice(cursor) });
  return tokens;
}
