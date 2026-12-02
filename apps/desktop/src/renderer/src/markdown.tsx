import React, { isValidElement, memo, useRef, useState, type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { languageDisplayName, languageFromClassName, tokenizeCode } from "./code-highlight.js";

/** Model text is untrusted: no raw HTML, embedded media, or executable/local URLs. */
export function markdownUrl(url: string): string {
  if (url.startsWith("#")) return url;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? url : "";
  } catch { return ""; }
}

function renderHighlightedChild(children: ReactNode): { label: string; node: ReactNode } {
  if (!isValidElement<{ className?: string; children?: ReactNode }>(children)) {
    return { label: "代码", node: children };
  }
  const language = languageFromClassName(children.props.className);
  const label = languageDisplayName(language);
  const raw = typeof children.props.children === "string" ? children.props.children : null;
  if (!raw || !language) return { label, node: children };
  const tokens = tokenizeCode(raw, language);
  if (tokens.length <= 1 && tokens[0]?.kind === "plain") return { label, node: children };
  const highlighted = React.cloneElement(
    children,
    undefined,
    tokens.map((token, index) => token.kind === "plain" ? token.text : <span key={index} className={`tok-${token.kind}`}>{token.text}</span>),
  );
  return { label, node: highlighted };
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const code = useRef<HTMLPreElement | null>(null);
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const { label, node } = renderHighlightedChild(children);
  return <div className="code-block"><div className="code-block-head"><span>{label}</span>
    <button type="button" onClick={() => {
      void navigator.clipboard.writeText(code.current?.textContent ?? "").then(() => setCopied("copied"), () => setCopied("failed"));
    }}>{copied === "copied" ? "已复制" : copied === "failed" ? "复制失败，重试" : "复制代码"}</button></div>
    <pre ref={code}>{node}</pre></div>;
}

export const MessageContent = memo(function MessageContent({ text }: { text: string }) {
  return <div className="message-content"><Markdown remarkPlugins={[remarkGfm]} skipHtml urlTransform={markdownUrl}
    components={{
      a: ({ children, href }) => href ? <a href={href} target={href.startsWith("#") ? undefined : "_blank"} rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
      img: ({ alt }) => <span className="media-placeholder">图片：{alt || "未显示（不会自动加载外部图片）"}</span>,
      table: ({ children }) => <div className="table-scroll"><table>{children}</table></div>,
      pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
    }}>{text}</Markdown></div>;
});
