import assert from "node:assert/strict";
import dns from "node:dns";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { LookupFunction } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, it } from "node:test";
import tls from "node:tls";
import { simulateReadableStream, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { AiSdkAgentLoop, InMemoryModelRegistry, ToolRegistry } from "@serika/ai-sdk-adapter";
import { DefaultAgentRuntime, InMemoryAgentCatalog, InMemoryAgentStore, JsonlAgentStore, type AgentEvent } from "@serika/core";
import { createRuntimeApp } from "./app.js";
import { createAssistantController } from "./assistant-controller.js";
import { FEED_DEFAULT_LIMIT, feedReadInputSchema, feedReadResultSchema, readFeed, type FeedReadResult } from "./feed-read.js";
import { createModuleHost } from "./module-host.js";
import { createWebModule } from "./modules/web-module.js";
import { createRssDigestWorker } from "./rss-digest.js";
import { createRssSubscriptionStore, rssItemKey } from "./rss-subscriptions.js";
import { createTaskStore } from "./task-store.js";
import { createScheduledDemoModel, createTaskWorkerAgent, parseTaskWorkerArgs } from "./task-worker-entry.js";
import { runTaskWorker } from "./task-worker.js";
import { builtinToolPermissions } from "./testing.js";
import { createToolConfirmation } from "./tool-confirmation.js";
import {
  fetchFeedDocument,
  fetchWebPage,
  validatePublicFeedItemUrl,
  validatePublicWebUrl,
  WEB_FETCH_MAX_RESPONSE_BYTES,
  WEB_FETCH_MAX_TEXT_BYTES,
  type ResolveWebHost,
  type WebFetchOptions,
} from "./web-fetch.js";
import { EXA_MCP_SEARCH_URL, webSearch, WEB_SEARCH_MAX_RESULTS, WEB_SEARCH_MAX_SNIPPET_LENGTH, WEB_SEARCH_MAX_TITLE_LENGTH } from "./web-search.js";

const NOW = new Date("2026-09-24T08:00:00.000Z");
const tempDirs: string[] = [];
afterEach(async () => { await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
async function makeDir(prefix = "serika-web-"): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

const TLS_FIXTURE = {
  key: `-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgBPCw8IfQGp9TE7KX\nJXsu1e3DWhqvlpqKDmrOnsuifUqhRANCAATq0ycEoPwqBVlmZv4bUCQ0yxRdFaWV\nvrjrj4dOh7Fd7Cl4HRtsatl+XZG9UgAiVeVkLD8TVb8dpeFlYGtFrJgN\n-----END PRIVATE KEY-----`,
  cert: `-----BEGIN CERTIFICATE-----\nMIIBnjCCAUSgAwIBAgIUMTP+1w9zk5875c1HxL7U9dux1s8wCgYIKoZIzj0EAwIw\nFzEVMBMGA1UEAwwMZGlhbC5leGFtcGxlMCAXDTIwMDEwMTAwMDAwMFoYDzIxMjYw\nMTAxMDAwMDAwWjAXMRUwEwYDVQQDDAxkaWFsLmV4YW1wbGUwWTATBgcqhkjOPQIB\nBggqhkjOPQMBBwNCAATq0ycEoPwqBVlmZv4bUCQ0yxRdFaWVvrjrj4dOh7Fd7Cl4\nHRtsatl+XZG9UgAiVeVkLD8TVb8dpeFlYGtFrJgNo2wwajAdBgNVHQ4EFgQUgjIv\nNeXyQ/lZEt8VHJWU35zeYGYwHwYDVR0jBBgwFoAUgjIvNeXyQ/lZEt8VHJWU35ze\nYGYwDwYDVR0TAQH/BAUwAwEB/zAXBgNVHREEEDAOggxkaWFsLmV4YW1wbGUwCgYI\nKoZIzj0EAwIDSAAwRQIhALp1eQpGfDKXmPKEag/K34K8aiDLLT3fXRwCRHGVCPaP\nAiBxovAyf65yTrgYWJYFS4pJP3dX6p0fEFvIfap205w32w==\n-----END CERTIFICATE-----`,
};

const { TCP }: { TCP: { prototype: { connect(req: unknown, addr: string, port: number): number; connect6(req: unknown, addr: string, port: number): number } } } = Reflect.get(process, "binding")("tcp_wrap");
const safeResolver = (address = "93.184.216.34"): ResolveWebHost => async () => [{ address, family: 4 }];
const laterLookup: LookupFunction = (_host, options, cb) => {
  queueMicrotask(() => options.all ? cb(null, [{ address: "127.0.0.1", family: 4 }, { address: "10.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4));
};
const textResp = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });
const mcpResp = (text: string, opts: { status?: number; isError?: boolean; sse?: boolean } = {}) => {
  const rpc = JSON.stringify({ result: { content: [{ type: "text", text }], isError: opts.isError ?? false } });
  return new Response(opts.sse === false ? rpc : `event: message\ndata: ${rpc}\n\n`, {
    status: opts.status ?? 200,
    headers: { "content-type": opts.sse === false ? "application/json" : "text/event-stream" },
  });
};
const feedOpts = (body: string, ct = "text/xml"): WebFetchOptions => ({
  now: () => NOW,
  resolveHost: safeResolver(),
  fetch: async () => new Response(body, { headers: { "content-type": `${ct}; charset=utf-8` } }),
});
const usage = { inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 2, text: 2, reasoning: undefined } };
const toolChunk = (name: string, id: string, input: unknown) => ({ stream: simulateReadableStream({ chunks: [
  { type: "stream-start" as const, warnings: [] },
  { type: "tool-call" as const, toolCallId: id, toolName: name, input: JSON.stringify(input) },
  { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage },
] }) });
const answerChunk = (text: string) => ({ stream: simulateReadableStream({ chunks: [
  { type: "stream-start" as const, warnings: [] },
  { type: "text-start" as const, id: "a" },
  { type: "text-delta" as const, id: "a", delta: text },
  { type: "text-end" as const, id: "a" },
  { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage },
] }) });

describe("fetchWebPage SSRF, transport pinning & extraction", () => {
  it("dials only validated IPv4/IPv6 candidates and pins HTTPS hops with Host, SNI, cert & cancel checks", async (t) => {
    const attempts: string[] = [];
    const refuse = (_req: unknown, addr: string) => { attempts.push(addr); return -1; };
    const m1 = t.mock.method(TCP.prototype, "connect", refuse);
    const m2 = t.mock.method(TCP.prototype, "connect6", refuse);
    t.mock.method(dns, "lookup", laterLookup);
    const failed = await fetchWebPage({ url: "http://dial.example/" }, {
      resolveHost: async () => [{ address: "93.184.216.34", family: 4 }, { address: "2606:4700::1111", family: 6 }, { address: "1.1.1.1", family: 4 }],
    });
    assert.deepEqual(attempts, ["93.184.216.34", "2606:4700::1111", "1.1.1.1"]);
    assert.equal(!failed.ok && failed.error.code, "NETWORK_ERROR");
    m1.mock.restore(); m2.mock.restore();

    const requests: { host: string | undefined; sni: string | false | null }[] = [];
    const ac = new AbortController();
    const cancelReason = new Error("cancel fixture");
    const server = createServer(TLS_FIXTURE, (req, res) => {
      requests.push({ host: req.headers.host, sni: req.socket instanceof tls.TLSSocket ? req.socket.servername : false });
      if (req.url === "/start") res.writeHead(302, { location: "/article" }).end();
      else if (req.url === "/cancel") ac.abort(cancelReason);
      else res.writeHead(200, { "content-type": "text/plain" }).end("fixture page");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); return new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r()))); });
    const port = (server.address() as { port: number }).port;
    const hops: string[] = [];
    const origConnect = TCP.prototype.connect;
    t.mock.method(TCP.prototype, "connect", function (this: typeof TCP.prototype, req: unknown, addr: string, p: number) {
      hops.push(addr);
      if (p !== port || (addr !== "93.184.216.34" && addr !== "198.18.0.24")) return -1;
      return origConnect.call(this, req, "127.0.0.1", p);
    });
    t.mock.method(TCP.prototype, "connect6", () => -1);
    let trust = true;
    const origTls = tls.connect;
    t.mock.method(tls, "connect", (opts: tls.ConnectionOptions) => origTls({ ...opts, ...(trust ? { ca: TLS_FIXTURE.cert } : {}) }));
    let resCount = 0;
    const ok = await fetchWebPage({ url: `https://dial.example:${port}/start` }, { resolveHost: async () => [{ address: ++resCount === 1 ? "93.184.216.34" : "198.18.0.24", family: 4 }] });
    assert.deepEqual(hops, ["93.184.216.34", "198.18.0.24"]);
    assert.ok(ok.ok && ok.value.text === "fixture page");
    assert.deepEqual(requests, [{ host: `dial.example:${port}`, sni: "dial.example" }, { host: `dial.example:${port}`, sni: "dial.example" }]);

    assert.equal(!(await fetchWebPage({ url: `https://other.example:${port}/` }, { resolveHost: safeResolver() })).ok, true);
    trust = false;
    assert.equal(!(await fetchWebPage({ url: `https://dial.example:${port}/` }, { resolveHost: safeResolver() })).ok, true);
    trust = true;
    await assert.rejects(fetchWebPage({ url: `https://dial.example:${port}/cancel` }, { resolveHost: safeResolver(), signal: ac.signal }), (e) => e === cancelReason);
  });

  it("blocks private/local/credentials/mixed DNS/fake-ip literal hosts & bad redirects while allowing fake-ip DNS answers", async () => {
    let calls = 0;
    const noFetch: typeof fetch = async () => { calls++; return textResp("bad"); };
    for (const url of ["http://127.0.0.1/", "http://[::1]/", "http://metadata.google.internal/", "http://10.0.0.2/", "https://u:p@example.com/", "file:///etc/passwd", "https://198.18.0.24/"]) {
      assert.equal((await fetchWebPage({ url }, { fetch: noFetch, resolveHost: safeResolver() })).ok, false, url);
    }
    assert.equal((await fetchWebPage({ url: "https://priv.example/" }, { fetch: noFetch, resolveHost: safeResolver("192.168.1.20") })).ok, false);
    assert.equal((await fetchWebPage({ url: "https://mixed.example/" }, { fetch: noFetch, resolveHost: async () => [{ address: "198.18.0.24", family: 4 }, { address: "10.0.0.8", family: 4 }] })).ok, false);
    assert.equal(calls, 0);

    for (const addr of ["198.18.0.24", "::ffff:198.18.0.24"]) {
      const ok = await fetchWebPage({ url: "https://nodejs.org/doc" }, { resolveHost: async () => [{ address: addr, family: addr.includes(":") ? 6 : 4 }], fetch: async () => textResp("docs") });
      assert.equal(ok.ok && ok.value.text, "docs");
    }
    // Redirects: block private/origin-escape/loop > 5
    const seen: string[] = [];
    const rPriv = await fetchWebPage({ url: "https://example.com/s" }, { resolveHost: safeResolver(), fetch: async (u) => { seen.push(String(u)); return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/secret" } }); } });
    assert.equal(!rPriv.ok && rPriv.error.code, "TARGET_BLOCKED");
    assert.deepEqual(seen, ["https://example.com/s"]);
    const rOrig = await fetchWebPage({ url: "https://example.com/s" }, { allowedOrigins: ["https://example.com"], resolveHost: safeResolver(), fetch: async () => new Response(null, { status: 302, headers: { location: "https://other.example/x" } }) });
    assert.equal(!rOrig.ok && rOrig.error.code, "ORIGIN_NOT_AUTHORIZED");
    let redirs = 0;
    const rLoop = await fetchWebPage({ url: "https://example.com/0" }, { resolveHost: safeResolver(), fetch: async () => new Response(null, { status: 302, headers: { location: `https://example.com/${++redirs}` } }) });
    assert.equal(!rLoop.ok && rLoop.error.code, "REDIRECT_LIMIT");
    assert.equal(redirs, 6);
  });

  it("extracts HTML, truncates UTF-8 cleanly at budget, and maps HTTP/content-type/timeout errors", async () => {
    const html = `<html><head><style>hide</style><script>bad()</script></head><body><h1>Title</h1><p>${"x".repeat(WEB_FETCH_MAX_TEXT_BYTES - 2)}你</p></body></html>`;
    const r = await fetchWebPage({ url: "https://example.com/p" }, { resolveHost: safeResolver(), fetch: async () => textResp(html, 200, { "content-type": "text/html; charset=utf-8" }) });
    assert.ok(r.ok && r.value.truncated && !r.value.text.includes("hide") && !r.value.text.includes("\uFFFD"));
    assert.ok(new TextEncoder().encode(r.value.text).byteLength <= WEB_FETCH_MAX_TEXT_BYTES);
    const big = await fetchWebPage({ url: "https://example.com/big" }, { resolveHost: safeResolver(), fetch: async () => textResp("a".repeat(WEB_FETCH_MAX_RESPONSE_BYTES + 1)) });
    assert.ok(big.ok && big.value.truncated && new TextEncoder().encode(big.value.text).byteLength === WEB_FETCH_MAX_TEXT_BYTES);
    assert.equal(!(await fetchWebPage({ url: "https://example.com/404" }, { resolveHost: safeResolver(), fetch: async () => textResp("no", 404) })).ok, true);
    const bin = await fetchWebPage({ url: "https://example.com/i" }, { resolveHost: safeResolver(), fetch: async () => textResp("PNG", 200, { "content-type": "image/png" }) });
    assert.equal(!bin.ok && bin.error.code, "UNSUPPORTED_CONTENT_TYPE");
    const to = await fetchWebPage({ url: "https://example.com/slow" }, { timeoutMs: 5, resolveHost: safeResolver(), fetch: (_u, init) => new Promise<Response>((_r, j) => { init?.signal?.addEventListener("abort", () => j(init.signal?.reason), { once: true }); }) });
    assert.equal(!to.ok && to.error.code, "TIMEOUT");
  });
});

describe("readFeed, fetchFeedDocument & webSearch", () => {
  it("parses RSS 2.0/Atom, rejects DTD/XXE/oversized/non-UTF8, and drops private item URLs without fetching", async () => {
    const feedUrl = "https://example.com/blog/feed.xml";
    const rssXml = `<rss version="2.0"><channel><title>Ex</title><item><title>First</title><guid>g1</guid><link>/one</link><description>a &amp; b</description></item><item><link>/no-title</link></item><item><title>Second</title><link>https://10.0.0.1/p</link><description>${"z".repeat(2010)}</description></item><item><title>Third</title><link>file:///etc/passwd</link></item></channel></rss>`;
    const rss = await readFeed({ url: feedUrl, limit: 2 }, feedOpts(rssXml));
    assert.ok(rss.ok && feedReadResultSchema.safeParse(rss).success && rss.value.truncated);
    assert.deepEqual(rss.value.items.map((i) => ({ t: i.title, u: i.url })), [{ t: "First", u: "https://example.com/one" }, { t: "Second", u: null }]);
    assert.equal(rss.value.items[1]?.summary?.length, 2000);

    const atomXml = `<feed xmlns="http://www.w3.org/2005/Atom"><title>J</title><entry><title>Old</title><link rel="enclosure" href="https://example.com/m"/><link rel="alternate" href="../old"/></entry><entry><title>New</title><link rel="alternate" href="file:///etc/passwd"/><link rel="related" href="https://example.com/new"/></entry></feed>`;
    const atom = await readFeed({ url: feedUrl }, feedOpts(atomXml, "application/atom+xml"));
    assert.ok(atom.ok && atom.value.format === "atom");
    assert.deepEqual(atom.value.items.map((i) => i.url), ["https://example.com/old", "https://example.com/new"]);

    for (const bad of [`<!DOCTYPE rss [<!ENTITY s SYSTEM "file:///etc/passwd">]><rss version="2.0"><channel><title>&s;</title></channel></rss>`, `<html></html>`, `<rss version="1.0"><channel/></rss>`]) {
      const r = await readFeed({ url: feedUrl }, feedOpts(bad));
      assert.equal(!r.ok && r.error.code, "INVALID_FEED");
    }
    const latin = await readFeed({ url: feedUrl }, feedOpts(`<?xml version="1.0" encoding="ISO-8859-1"?><rss version="2.0"><channel/></rss>`));
    assert.equal(!latin.ok && latin.error.code, "UNSUPPORTED_ENCODING");
    const over = await readFeed({ url: feedUrl }, feedOpts(`<rss version="2.0"><channel>${" ".repeat(512 * 1024)}<item><title>t</title></item></channel></rss>`));
    assert.equal(!over.ok && over.error.code, "FEED_INCOMPLETE");
    assert.equal(feedReadInputSchema.safeParse({ url: feedUrl, limit: 21 }).success, false);
    assert.equal(validatePublicWebUrl("https://u:p@example.com/"), null);
    assert.equal(await validatePublicFeedItemUrl("https://public.example/a", { resolveHost: safeResolver("192.168.1.2") }), null);
    assert.equal(await validatePublicFeedItemUrl("https://public.example/a", { resolveHost: safeResolver("198.18.0.24") }), "https://public.example/a");

    const mislabeled = await fetchFeedDocument({ url: feedUrl }, feedOpts(`<rss>${"x".repeat(WEB_FETCH_MAX_TEXT_BYTES)}</rss>`, "text/html"));
    assert.ok(mislabeled.ok && !mislabeled.value.truncated);
    const badFeedRedir = await fetchFeedDocument({ url: feedUrl }, { resolveHost: safeResolver(), fetch: async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/f" } }) });
    assert.equal(!badFeedRedir.ok && badFeedRedir.error.code, "TARGET_BLOCKED");
    assert.equal((await readFeed({ url: feedUrl }, feedOpts(`<rss version="2.0"><channel>${Array.from({ length: FEED_DEFAULT_LIMIT + 1 }, (_, n) => `<item><title>${n}</title></item>`).join("")}</channel></rss>`))).ok, true);
  });

  it("maps keyless Exa MCP search results, filters private URLs, and handles RPC/HTTP/input/cancel errors", async () => {
    let reqUrl = ""; let reqInit: RequestInit | undefined;
    const ok = await webSearch({ query: " Serika ", limit: 2 }, { fetch: async (u, init) => {
      reqUrl = String(u); reqInit = init;
      return mcpResp(`Title: ${"T".repeat(WEB_SEARCH_MAX_TITLE_LENGTH + 5)}\nURL: https://example.com/1\nHighlights:\n${"S".repeat(WEB_SEARCH_MAX_SNIPPET_LENGTH + 5)}\n\nTitle: two\nURL: https://example.com/2\nHighlights:\nsecond`);
    } });
    assert.ok(ok.ok && ok.value.query === "Serika" && reqUrl === EXA_MCP_SEARCH_URL && reqInit?.redirect === "error");
    assert.equal(ok.value.results[0]?.title.length, WEB_SEARCH_MAX_TITLE_LENGTH);
    assert.equal(ok.value.results[0]?.snippet.length, WEB_SEARCH_MAX_SNIPPET_LENGTH);
    assert.equal((reqInit?.headers as Record<string, string>)["x-api-key"], undefined);

    const many = await webSearch({ query: "m", limit: WEB_SEARCH_MAX_RESULTS }, { fetch: async () => mcpResp(Array.from({ length: WEB_SEARCH_MAX_RESULTS + 2 }, (_, i) => `Title: ${i}\nURL: https://example.com/${i}\nHighlights:\nh`).join("\n\n")) });
    assert.ok(many.ok && many.value.results.length === WEB_SEARCH_MAX_RESULTS && many.value.truncated);
    const filt = await webSearch({ query: "f", limit: 1 }, { fetch: async () => mcpResp("Title: p\nURL: file:///etc/passwd\nHighlights:\nn\n\nTitle: ok\nURL: https://example.com/ok\nHighlights:\ny") });
    assert.deepEqual(filt.ok ? filt.value.results.map((r) => r.url) : [], ["https://example.com/ok"]);
    assert.equal(!(await webSearch({ query: "bad" }, { fetch: async () => new Response("nope") })).ok, true);
    assert.equal(!(await webSearch({ query: "err" }, { fetch: async () => mcpResp("down", { isError: true }) })).ok, true);
    assert.equal(!(await webSearch({ query: "  " }, { fetch: async () => { throw new Error("no network"); } })).ok, true);
    const rl = await webSearch({ query: "rl" }, { fetch: async () => new Response("slow", { status: 429 }) });
    assert.equal(!rl.ok && rl.error.code, "RATE_LIMITED");
    const ac = new AbortController(); ac.abort(new Error("user stopped"));
    await assert.rejects(webSearch({ query: "c" }, { signal: ac.signal }), /user stopped/);
  });
});

describe("web loop & denial latch", () => {
  it("forwards search/fetch results through one Run and latches web_fetch after same-step web_search denial", async () => {
    const first = "https://example.org/failed", second = "https://example.org/source";
    let step = 0;
    const model = new MockLanguageModelV3({ doStream: async () => {
      switch (++step) {
        case 1: return toolChunk("web_search", "s1", { query: "event loop", limit: 2 });
        case 2: return toolChunk("web_fetch", "f1", { url: first });
        case 3: return toolChunk("web_fetch", "f2", { url: second });
        default: return answerChunk(`Verified ${second}`);
      }
    } });
    const host = createModuleHost([createWebModule({
      searchEnabled: true,
      searchFetch: async () => mcpResp(`Title: F\nURL: ${first}\nHighlights:\nc\n\nTitle: S\nURL: ${second}\nHighlights:\nc`),
      resolveHost: safeResolver(),
      fetch: async (u) => String(u) === first ? textResp("down", 503) : textResp("<h1>Loop</h1><p>Callbacks.</p>", 200, { "content-type": "text/html" }),
    })], { notify: () => undefined });
    try {
      const store = new InMemoryAgentStore();
      const rt = new DefaultAgentRuntime({ store, catalog: new InMemoryAgentCatalog([{ id: "w", version: "1", model: "t", instructions: "i", tools: ["web_search", "web_fetch"], limits: { maxSteps: 5, totalTimeoutMs: 10_000, stepTimeoutMs: 2_000 } }]), loop: new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ t: model }), tools: new ToolRegistry(host.tools) }), beforeToolExecute: () => ({ allow: true }) });
      const res = await (await rt.run({ agentId: "w", threadId: "w", messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "find" }] }] })).result;
      assert.equal(res.status, "completed");
      const tr = JSON.stringify(await store.getMessages("w"));
      assert.match(tr, /HTTP_STATUS/);
      assert.match(tr, /Callbacks/);
    } finally { host.dispose(); }

    // Same-step denial latch
    let exaCalls = 0; let pageCalls = 0; let out = "";
    const conf = createToolConfirmation(new Writable({ write(c, _e, cb) { out += String(c); cb(); } }), { toolPermissions: builtinToolPermissions() });
    conf.beginRun();
    let dStep = 0;
    const dModel = new MockLanguageModelV3({ doStream: async () => ++dStep === 1 ? { stream: simulateReadableStream({ chunks: [
      { type: "stream-start" as const, warnings: [] },
      { type: "tool-call" as const, toolCallId: "s1", toolName: "web_search", input: JSON.stringify({ query: "q" }) },
      { type: "tool-call" as const, toolCallId: "f1", toolName: "web_fetch", input: JSON.stringify({ url: "https://example.org/source" }) },
      { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage },
    ] }) } : answerChunk("denied") });
    const dHost = createModuleHost([createWebModule({ searchEnabled: true, searchFetch: async () => { exaCalls++; throw new Error("no"); }, fetch: async () => { pageCalls++; throw new Error("no"); } })], { notify: () => undefined });
    try {
      const store = new InMemoryAgentStore();
      const rt = new DefaultAgentRuntime({ store, catalog: new InMemoryAgentCatalog([{ id: "wd", version: "1", model: "t", instructions: "i", tools: ["web_search", "web_fetch"], limits: { maxSteps: 3, totalTimeoutMs: 10_000, stepTimeoutMs: 2_000 } }]), loop: new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ t: dModel }), tools: new ToolRegistry(dHost.tools) }), beforeToolExecute: (inp) => { const d = conf.beforeToolExecute(inp); if (inp.toolName === "web_search") queueMicrotask(() => conf.handleLine("n")); return d; } });
      const res = await (await rt.run({ agentId: "wd", threadId: "wd", messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "q" }] }] })).result;
      conf.endRun();
      assert.equal(res.status, "completed");
      assert.equal(exaCalls, 0);
      assert.equal(pageCalls, 0);
      assert.doesNotMatch(out, /Tool: web_fetch/);
      assert.match(JSON.stringify(await store.getMessages("wd")), /web_search was denied in this Run/);
    } finally { dHost.dispose(); }
  });
});

describe("RSS digest worker & controller", () => {
  const item = (id: string) => ({ id, title: `Title ${id}`, url: `https://example.com/${id}`, summary: "s", publishedAt: null });
  const feed = (ids: string[]): FeedReadResult => ({ ok: true, value: { requestedUrl: "https://example.com/feed", finalUrl: "https://example.com/feed", fetchedAt: "2026-10-03T01:00:00Z", format: "rss2", feedTitle: "Ex", items: ids.map(item), truncated: false } });
  async function rssFixture() {
    const root = await makeDir("serika-rss-");
    let now = Date.parse("2026-10-03T00:00:00Z");
    const tasks = createTaskStore(join(root, ".runloom/tasks.json"), { now: () => now });
    const store = createRssSubscriptionStore(join(root, ".runloom/rss.json"), createTaskStore(join(root, ".runloom/tasks.json")));
    let v = await store.update({ action: "add", expectedRevision: 1, name: "Ex", url: "https://example.com/feed" }, tasks); assert.ok(v.ok);
    v = await store.update({ action: "schedule", expectedRevision: v.value.revision, recurrence: { kind: "daily", time: "01:00", utcOffset: "+00:00" } }, tasks); assert.ok(v.ok);
    return { root, tasks, store, advance: (ms = 86400000) => { now += ms; }, claim: async () => { now += 86400000; const c = await tasks.claimNextDue(); assert.ok(c.ok && c.value); return c.value; } };
  }

  it("handles empty batch deterministically, baseline/dedupe/restart, partial failure, auth revocation & safe retry", async () => {
    assert.equal(rssItemKey(item("a")), rssItemKey({ ...item("a"), title: "chg" }));
    assert.equal(parseTaskWorkerArgs(["--home", "/tmp/h", "--workspace", "/tmp", "--rss"]).rss, true);
    assert.throws(() => parseTaskWorkerArgs(["--home", "/tmp/h", "--workspace", "/tmp", "--rss", "--rss"]));

    // Empty batch skips model & notification
    const f0 = await rssFixture();
    const ac0 = new AbortController();
    const d0 = createRssDigestWorker(join(f0.root, ".runloom/rss.json"), f0.tasks, { enabled: true, fetch: async () => feed([]) });
    f0.advance();
    await runTaskWorker({ store: f0.tasks, signal: ac0.signal, runtime: { run: async () => { throw new Error("no model"); } }, prepareTask: d0.prepare, recoverPreparedTasks: d0.recover, settlePreparedTask: d0.settle, notify: async () => { throw new Error("quiet"); }, onTaskFinished: () => ac0.abort() });
    const l0 = await f0.tasks.list({ inbox: true }); assert.ok(l0.ok && l0.value.tasks.length === 1);
    const t0 = await f0.tasks.get(l0.value.tasks[0]!.id);
    assert.ok(t0.ok && t0.value.execution === "deterministic" && t0.value.notification === null);

    // Baseline, dedupe, recovery, safe-retry reuse, revocation mid-fetch
    const f = await rssFixture();
    let calls = 0; let ids = ["a", "b"];
    const w = () => createRssDigestWorker(join(f.root, ".runloom/rss.json"), f.tasks, { enabled: true, fetch: async () => { calls++; return feed(ids); } });
    const first = await f.claim();
    const p1 = await w().prepare(first, new AbortController().signal); assert.ok(p1);
    assert.equal((await f.store.read()).sources[0]!.seen.length, 0);
    // Safe-retry reuses frozen batch
    assert.ok((await f.tasks.retry(first.id, { runId: null, error: { code: "MODEL_TIMEOUT", message: "t" }, nextRunAt: "2026-10-04T00:00:01Z" })).ok);
    f.advance(1000);
    const again = await f.tasks.claimNextDue(); assert.ok(again.ok && again.value);
    assert.equal((await w().prepare(again.value, new AbortController().signal))?.prompt, p1.prompt);
    assert.equal(calls, 1);
    assert.ok((await f.tasks.finish(first.id, { status: "completed", runId: "r1", resultText: p1.formatResult("ok") })).ok);
    await w().recover();
    assert.equal((await f.store.read()).sources[0]!.seen.length, 2);

    // Unconfigured --rss rejected & foreign recurringTaskId rejected
    await assert.rejects(createRssDigestWorker(join(f.root, ".runloom/rss.json"), f.tasks, { enabled: false, fetch: async () => feed(["a"]) }).prepare(first, new AbortController().signal), /--rss/);
    await assert.rejects(w().prepare({ ...first, recurringTaskId: "foreign" }, new AbortController().signal), /exact enabled/);

    // Worker executes no-tool RSS Run
    const f2 = await rssFixture();
    const agent = createTaskWorkerAgent({ modelAlias: "mock", model: createScheduledDemoModel(), store: new JsonlAgentStore({ directory: join(f2.root, "tr") }) });
    try {
      f2.advance();
      const rss = createRssDigestWorker(join(f2.root, ".runloom/rss.json"), f2.tasks, { enabled: true, fetch: async () => feed(["a"]) });
      const stop = new AbortController();
      await runTaskWorker({ store: f2.tasks, runtime: agent.runtime, signal: stop.signal, prepareTask: rss.prepare, recoverPreparedTasks: rss.recover, settlePreparedTask: rss.settle, onTaskFinished: (t) => { assert.match(t.resultText!, /Title a/); stop.abort(); } });
      assert.equal((await f2.store.read()).sources[0]!.seen.length, 1);
    } finally { agent.dispose(); }

    // Bad RSS file / symlink fail closed
    const bad = await makeDir("serika-rss-bad-");
    const bs = createRssSubscriptionStore(join(bad, ".runloom/rss.json"), createTaskStore(join(bad, ".runloom/tasks.json")));
    assert.ok((await bs.get()).ok);
    await assert.rejects(readFile(join(bad, ".runloom/rss.json")), { code: "ENOENT" });
    await writeFile(join(bad, "outside.json"), "{}");
    await mkdir(join(bad, ".runloom"), { recursive: true });
    await symlink(join(bad, "outside.json"), join(bad, ".runloom/rss.json"));
    assert.equal((await bs.get()).ok, false);
  });

  it("keeps Controller RSS requests workspace-bound, read-only on query, revision-checked and idle-only", async () => {
    const root = await makeDir("serika-rss-ctrl-");
    const ws = join(root, "workspace"); await mkdir(ws);
    await writeFile(join(root, "config.json"), JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { task: { enabled: true } } }));
    const ctrl = createAssistantController(await createRuntimeApp({ directory: join(root, "tr"), assistant: { dataDirectory: join(ws, ".runloom"), threadId: "rss", configPath: join(root, "config.json") }, modelAlias: "mock", model: createScheduledDemoModel(), output: new PassThrough(), cwd: root, env: {} }));
    try {
      assert.ok((await ctrl.rss.getSubscriptions()).ok);
      assert.ok((await ctrl.rss.getInbox()).ok);
      await assert.rejects(readFile(join(ws, ".runloom/rss.json")), { code: "ENOENT" });
      const added = await ctrl.rss.updateSubscriptions({ action: "add", expectedRevision: 1, name: "Ex", url: "https://example.com/feed" }); assert.ok(added.ok);
      assert.equal((await ctrl.rss.updateSubscriptions({ action: "add", expectedRevision: added.value.revision, name: "F", url: "https://example.org/feed", workspace: "/out" } as never)).ok, false);
      const pend = ctrl.rss.updateSubscriptions({ action: "source-enabled", expectedRevision: added.value.revision, id: added.value.sources[0]!.id, enabled: false });
      const busy = await ctrl.rss.updateSubscriptions({ action: "remove", expectedRevision: added.value.revision, id: added.value.sources[0]!.id });
      assert.equal(!busy.ok && busy.error.code, "BUSY");
      assert.ok((await pend).ok);
      const stale = await ctrl.rss.updateSubscriptions({ action: "remove", expectedRevision: added.value.revision, id: added.value.sources[0]!.id });
      assert.equal(!stale.ok && stale.error.code, "RSS_CONFLICT");
    } finally { await ctrl.shutdown(); }
  });
});
