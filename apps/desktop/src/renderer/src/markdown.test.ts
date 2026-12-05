import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { tokenizeCode } from "./code-highlight.js";
import { markdownUrl, MessageContent } from "./markdown.js";

it("renders readable headings, lists, code and GFM tables", () => {
  const html = renderToStaticMarkup(createElement(MessageContent, { text: "## 结论\n\n**明确**的结论。\n\n- 步骤一\n- 步骤二\n\n```ts\nconst a = 1;\n```\n\n| 项目 | 状态 |\n|---|---|\n|测试|通过|" }));
  assert.match(html, /<h2>结论<\/h2>/);
  assert.match(html, /<strong>明确<\/strong>/);
  assert.match(html, /<li>步骤一<\/li>/);
  assert.match(html, /<pre><code class="language-ts">/);
  assert.match(html, /<span>TypeScript<\/span>/);
  assert.match(html, /class="tok-keyword">const<\/span>/);
  assert.match(html, /class="table-scroll"><table>/);
});

it("does not execute HTML, load images, or create local/executable links", () => {
  const html = renderToStaticMarkup(createElement(MessageContent, { text: '<script>alert(1)</script>\n\n[坏链接](javascript:alert) [本地](file:///secret) [正常](https://example.com)\n\n![私密](https://example.com/tracker.png)' }));
  assert.doesNotMatch(html, /<script|<img|javascript:|file:\/\/\/|src=/);
  assert.match(html, /href="https:\/\/example.com"/);
  assert.match(html, /noopener noreferrer/);
  for (const url of ["data:text/html,x", "command:run", "file:///secret", "/local", "//example.com"]) assert.equal(markdownUrl(url), "");
});

it("tokenizeCode and MessageContent treat unclosed block comments as comments without mis-tokenizing interior code", () => {
  const source = "const a = 1; /* unclosed const return 42\nstill inside comment";
  const tokens = tokenizeCode(source, "ts");
  assert.equal(tokens.map(token => token.text).join(""), source);
  assert.deepEqual(tokens[0], { kind: "keyword", text: "const" });
  const commentTokens = tokens.filter(token => token.kind === "comment");
  assert.deepEqual(commentTokens, [{ kind: "comment", text: "/* unclosed const return 42\nstill inside comment" }]);
  assert.equal(tokens.filter(token => token.kind === "keyword").length, 1);

  const html = renderToStaticMarkup(createElement(MessageContent, { text: `\`\`\`ts\n${source}\n\`\`\`` }));
  assert.match(html, /class="tok-comment">\/\* unclosed const return 42\nstill inside comment\n?<\/span>/);
});

it("escapes <script> and </script> inside highlighted code strings and comments with zero raw HTML injection", () => {
  const code = 'const x = "<script>alert(1)</script>";\n/* </script><img src=x onerror=alert(1)>';
  const tokens = tokenizeCode(code, "ts");
  assert.equal(tokens.map(token => token.text).join(""), code);
  assert.deepEqual(
    tokens.find(token => token.kind === "string"),
    { kind: "string", text: '"<script>alert(1)</script>"' },
  );
  assert.deepEqual(
    tokens.find(token => token.kind === "comment"),
    { kind: "comment", text: "/* </script><img src=x onerror=alert(1)>" },
  );

  const html = renderToStaticMarkup(createElement(MessageContent, { text: `\`\`\`ts\n${code}\n\`\`\`` }));
  assert.doesNotMatch(html, /<\/?script\b|<img\b/i);
  assert.match(html, /class="tok-string">&quot;&lt;script&gt;alert\(1\)&lt;\/script&gt;&quot;<\/span>/);
  assert.match(html, /class="tok-comment">\/\* &lt;\/script&gt;&lt;img src=x onerror=alert\(1\)&gt;\n?<\/span>/);
});

it("tokenizeCode handles huge single-line minified JS, JSON, and repeated unclosed comments in milliseconds without backtracking stalls", () => {
  const minifiedJs = 'const s="<script>";'.repeat(6000);
  const startJs = performance.now();
  const jsTokens = tokenizeCode(minifiedJs, "js");
  const elapsedJs = performance.now() - startJs;
  assert.equal(jsTokens.map(token => token.text).join(""), minifiedJs);
  assert.equal(jsTokens.filter(token => token.kind === "keyword").length, 6000);
  assert.equal(elapsedJs < 500, true, `minified JS tokenization took ${elapsedJs.toFixed(1)}ms`);

  const minifiedJson = `{${Array.from({ length: 4000 }, (_, i) => `"k${i}":"v${i}"`).join(",")}}`;
  const startJson = performance.now();
  const jsonTokens = tokenizeCode(minifiedJson, "json");
  const elapsedJson = performance.now() - startJson;
  assert.equal(jsonTokens.map(token => token.text).join(""), minifiedJson);
  assert.equal(jsonTokens.filter(token => token.kind === "property").length, 4000);
  assert.equal(jsonTokens.filter(token => token.kind === "string").length, 4000);
  assert.equal(elapsedJson < 500, true, `minified JSON tokenization took ${elapsedJson.toFixed(1)}ms`);

  const adversarialComments = `${"/* ".repeat(10000)}const x = 1;`;
  const startComments = performance.now();
  const commentTokens = tokenizeCode(adversarialComments, "ts");
  const elapsedComments = performance.now() - startComments;
  assert.deepEqual(commentTokens, [{ kind: "comment", text: adversarialComments }]);
  assert.equal(elapsedComments < 200, true, `repeated unclosed block comments took ${elapsedComments.toFixed(1)}ms`);
});
