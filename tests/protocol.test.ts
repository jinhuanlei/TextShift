import { test, TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { once } from "node:events";
import { generationURL, normalizeURL, Provider, providerSchema } from "../src/provider";
import { thinkingOptions } from "../src/protocol";
import { describeError, discoverModels, generate, ServiceError, testConnection } from "../src/service";

type Seen = { url: string; headers: IncomingMessage["headers"]; body: unknown };

async function serve(t: TestContext, handle: (res: ServerResponse, seen: Seen) => void) {
  const sent: Seen[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const seen = { url: req.url!, headers: req.headers, body: body ? JSON.parse(body) : undefined };
    sent.push(seen);
    handle(res, seen);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { base: "http://127.0.0.1:" + address.port + "/prefix/v1", sent };
}

const json = (res: ServerResponse, value: unknown, status = 200) =>
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
const events = (res: ServerResponse, list: unknown[]) =>
  res
    .writeHead(200, { "Content-Type": "text/event-stream" })
    .end(list.map((e) => "data: " + (typeof e === "string" ? e : JSON.stringify(e)) + "\n\n").join(""));
const signal = () => AbortSignal.timeout(5000);
const secret = "sk-test-secret";
const messages = [
  { role: "system", content: "rules" },
  { role: "user", content: "input" },
] as const;

const chat = (content: string, finish_reason = "stop") => ({
  choices: [{ message: { content }, delta: { content }, finish_reason }],
});
const response = (text: string, status = "completed") => ({
  status,
  error: null,
  output: [
    { type: "reasoning", content: [{ type: "output_text", text: "hidden" }] },
    { type: "message", content: [{ type: "output_text", text }] },
  ],
});
const claude = (text: string, stop_reason = "end_turn") => ({
  type: "message",
  stop_reason,
  content: [
    { type: "thinking", thinking: "hidden" },
    { type: "text", text },
  ],
});
const gemini = (text: string, finishReason?: string) => ({
  candidates: [{ content: { parts: [{ text: "hidden", thought: true }, { text }] }, finishReason }],
});

const delta = (text: string) => ({ type: "response.output_text.delta", delta: text });
const textDelta = (text: string) => ({ type: "content_block_delta", delta: { type: "text_delta", text } });
const stopReason = (stop_reason: string) => ({ type: "message_delta", delta: { stop_reason } });

const cases = [
  {
    protocol: "chat",
    path: () => "/chat/completions",
    auth: ["authorization", "Bearer " + secret],
    body: (stream: boolean) => ({ model: "m", messages, stream }),
    complete: chat("OK"),
    stream: [chat("O", ""), chat("K"), "[DONE]"],
    bad: [
      [chat(""), /no text/],
      [chat("x", "length"), /ended early/],
      [{ error: { message: secret } }, /returned an error/],
      [{ choices: [{ message: { refusal: "no" }, finish_reason: "stop" }] }, /declined/],
    ],
    badStream: [
      [[chat("half", "")], /interrupted/],
      [[chat("x", "length"), "[DONE]"], /ended early/],
      [[chat("x", ""), { error: secret }, "[DONE]"], /returned an error/],
      [["[DONE]"], /no text/],
      [["nope"], /Malformed/],
    ],
  },
  {
    protocol: "responses",
    path: () => "/responses",
    auth: ["authorization", "Bearer " + secret],
    body: (stream: boolean) => ({
      model: "m",
      instructions: "rules",
      input: [messages[1]],
      stream,
      store: false,
    }),
    complete: response("OK"),
    stream: [
      { type: "response.reasoning_summary_text.delta", delta: "hidden" },
      { type: "response.output_text.delta", delta: "O" },
      { type: "response.output_text.delta", delta: "K" },
      { type: "response.completed" },
    ],
    bad: [
      [response(""), /no text/],
      [response("x", "incomplete"), /ended early/],
      [{ error: { message: secret } }, /returned an error/],
      [{ status: "completed", output: [{ type: "message", content: [{ type: "refusal" }] }] }, /declined/],
    ],
    badStream: [
      [[delta("half")], /interrupted/],
      [[delta("x"), { type: "response.incomplete" }, { type: "response.completed" }], /ended early/],
      [[delta("x"), { type: "response.failed" }, { type: "response.completed" }], /returned an error/],
      [[delta("x"), { type: "error", message: secret }, { type: "response.completed" }], /returned an error/],
      [[delta("x"), { type: "response.refusal.delta" }, { type: "response.completed" }], /declined/],
      [[{ type: "response.completed" }], /no text/],
    ],
  },
  {
    protocol: "anthropic",
    path: () => "/messages",
    auth: ["x-api-key", secret],
    body: (stream: boolean) => ({
      model: "m",
      max_tokens: 64000,
      system: "rules",
      messages: [messages[1]],
      stream,
    }),
    complete: claude("OK"),
    stream: [
      { type: "message_start" },
      { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hidden" } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "O" } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "K" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ],
    bad: [
      [claude(""), /no text/],
      [claude("x", "max_tokens"), /ended early/],
      [{ type: "error", error: { message: secret } }, /returned an error/],
      [claude("x", "refusal"), /declined/],
    ],
    badStream: [
      [[textDelta("half")], /interrupted/],
      [[textDelta("x"), stopReason("end_turn")], /interrupted/],
      [[textDelta("x"), stopReason("max_tokens"), { type: "message_stop" }], /ended early/],
      [[textDelta("x"), stopReason("refusal"), { type: "message_stop" }], /declined/],
      [[textDelta("x"), { type: "error", error: { message: secret } }], /returned an error/],
      [[stopReason("end_turn"), { type: "message_stop" }], /no text/],
    ],
  },
  {
    protocol: "gemini",
    path: (stream: boolean) => "/models/m:" + (stream ? "streamGenerateContent?alt=sse" : "generateContent"),
    auth: ["x-goog-api-key", secret],
    body: () => ({
      systemInstruction: { parts: [{ text: "rules" }] },
      contents: [{ role: "user", parts: [{ text: "input" }] }],
    }),
    complete: gemini("OK", "STOP"),
    stream: [gemini("O"), gemini("K", "STOP")],
    bad: [
      [gemini("", "STOP"), /no text/],
      [gemini("x", "MAX_TOKENS"), /ended early/],
      [{ promptFeedback: { blockReason: "SAFETY" } }, /declined/],
    ],
    badStream: [
      [[gemini("half")], /interrupted/],
      [[gemini("x", "STOP"), gemini("", "SAFETY")], /ended early/],
      [[gemini("x", "STOP"), { error: { message: secret } }], /returned an error/],
      [[gemini("", "STOP")], /no text/],
    ],
  },
] as const;

for (const item of cases) {
  for (const streaming of [true, false]) {
    test(`A07/A15/A16: ${item.protocol} ${streaming ? "streaming" : "complete"} generation`, async (t) => {
      let reply = (res: ServerResponse) =>
        void (streaming ? events(res, [...item.stream]) : json(res, item.complete));
      const { base, sent } = await serve(t, (res) => reply(res));
      const provider: Provider = {
        kind: "Custom",
        base,
        model: "m",
        protocol: item.protocol,
        apiKey: secret,
        streaming,
      };
      const pieces: string[] = [];
      assert.equal(await generate(provider, [...messages], signal(), (v) => pieces.push(v)), "OK");
      assert.deepEqual(pieces, streaming ? ["O", "OK"] : ["OK"]);
      assert.equal(sent[0]!.url, "/prefix/v1" + item.path(streaming));
      assert.equal(generationURL(provider), base + item.path(streaming));
      assert.equal(sent[0]!.headers[item.auth[0]], item.auth[1]);
      assert.deepEqual(sent[0]!.body, item.body(streaming));
      assert.equal(await testConnection(provider, signal()), "OK");

      for (const [bad, expected] of streaming ? item.badStream : item.bad) {
        reply = (res) => void (streaming ? events(res, bad as unknown as unknown[]) : json(res, bad));
        const before = sent.length;
        await assert.rejects(testConnection(provider, signal()), (e: Error) => {
          assert.ok(e instanceof ServiceError, String(e));
          assert.match(e.message, expected);
          assert.ok(!e.message.includes(secret));
          return true;
        });
        assert.equal(sent.length, before + 1, "no automatic retry");
      }
      // The other response mode is rejected, not silently accepted or resent.
      reply = (res) => void (streaming ? json(res, item.complete) : events(res, [...item.stream]));
      const before = sent.length;
      await assert.rejects(testConnection(provider, signal()), /Expected a/);
      assert.equal(sent.length, before + 1);
    });
  }
}

test("A16: HTTP failures, redirects, aborts and dropped connections are categorized", async (t) => {
  let reply: (res: ServerResponse) => void = () => {};
  const target = await serve(t, (res) => json(res, chat("leaked")));
  const { base, sent } = await serve(t, (res) => reply(res));
  const provider: Provider = { kind: "OpenAI", base, model: "m", protocol: "chat", apiKey: secret };
  const category = (expected: string) => (e: unknown) => {
    assert.ok(e instanceof ServiceError, String(e));
    assert.equal(e.category, expected);
    assert.ok(!describeError(e).includes(secret));
    return true;
  };
  for (const [status, body, expected] of [
    [401, {}, "auth"],
    [400, { error: { status: "INVALID_ARGUMENT", message: "API key not valid." } }, "auth"],
    [403, {}, "permission"],
    [404, {}, "model"],
    [400, { error: { code: "model_not_found" } }, "model"],
    [429, {}, "rate_limit"],
    [500, { error: secret }, "server"],
    [504, {}, "timeout"],
  ] as const) {
    reply = (res) => void json(res, body, status);
    const before = sent.length;
    await assert.rejects(testConnection(provider, signal()), category(expected));
    assert.equal(sent.length, before + 1);
  }
  reply = (res) => void res.writeHead(307, { Location: target.base + "/chat/completions" }).end();
  await assert.rejects(testConnection(provider, signal()), category("network"));
  assert.equal(target.sent.length, 0);
  reply = (res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: " + JSON.stringify(chat("half", "")) + "\n\n", () => res.destroy());
  };
  await assert.rejects(testConnection(provider, signal()), category("interrupted"));
  const caller = new AbortController();
  reply = (res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: " + JSON.stringify(chat("half", "")) + "\n\n");
  };
  await assert.rejects(
    generate(provider, [...messages], caller.signal, () => caller.abort()),
    { name: "AbortError" },
  );
  reply = () => {};
  await assert.rejects(testConnection(provider, AbortSignal.timeout(50)), { name: "TimeoutError" });
  const before = sent.length;
  await assert.rejects(testConnection({ ...provider, apiKey: "" }, signal()), category("auth"));
  await assert.rejects(testConnection({ ...provider, apiKey: "bad\nkey" }, signal()), (e: unknown) =>
    describeError(e).startsWith("Invalid service settings"),
  );
  assert.equal(sent.length, before);
});

test("A26: every protocol discovers all pages, deduplicates and tags capability", async (t) => {
  const { base, sent } = await serve(t, (res, { url }) => {
    const query = new URL(url, "http://x").searchParams;
    if (url.includes("/api/tags")) return void json(res, { models: [{ name: "tiny:1" }] });
    if (query.has("pageSize"))
      return void json(
        res,
        query.has("pageToken")
          ? {
              models: [
                { name: "models/late-002", supportedGenerationMethods: ["generateContent"] },
                { name: "models/bare" },
              ],
            }
          : {
              models: [
                { name: "models/embed", displayName: "Embed", supportedGenerationMethods: ["embedContent"] },
              ],
              nextPageToken: "two",
            },
      );
    const second = query.has("after") || query.has("after_id");
    json(
      res,
      second
        ? {
            data: [{ id: "a" }, { id: "team/new:2", display_name: "New", lifecycle: "retired" }],
            has_more: false,
          }
        : { data: [{ id: "a", lifecycle: "odd" }], has_more: true, last_id: "a" },
    );
  });
  const ids = async (kind: Provider["kind"]) =>
    (await discoverModels({ kind, base, apiKey: secret }, signal())).map((m) => m.id);

  assert.deepEqual(await ids("OpenAI"), ["a", "team/new:2"]);
  assert.equal(sent[0]!.url, "/prefix/v1/models");
  assert.equal(sent[1]!.url, "/prefix/v1/models?after=a");
  assert.equal(sent[0]!.headers.authorization, "Bearer " + secret);

  const claudeModels = await discoverModels({ kind: "Claude", base, apiKey: secret }, signal());
  assert.deepEqual(claudeModels[1], {
    id: "team/new:2",
    name: "New",
    capability: "unknown",
    lifecycle: "retired",
  });
  assert.equal(sent.at(-1)!.headers["x-api-key"], secret);
  assert.equal(sent.at(-1)!.headers["anthropic-version"], "2023-06-01");
  const last = new URL(sent.at(-1)!.url, "http://x").searchParams;
  assert.equal(last.get("after_id"), "a");
  assert.deepEqual(last.getAll("lifecycle[]"), ["active", "deprecated", "retired"]);

  const geminiModels = await discoverModels({ kind: "Gemini", base, apiKey: secret }, signal());
  assert.deepEqual(
    geminiModels.map((m) => [m.id, m.capability]),
    [
      ["embed", "unsupported"],
      ["late-002", "text"],
      ["bare", "unknown"],
    ],
  );
  assert.equal(sent.at(-1)!.headers["x-goog-api-key"], secret);
  assert.ok(sent.every((s) => !s.url.includes(secret)));

  assert.deepEqual(await ids("Ollama"), ["tiny:1"]);
  assert.equal(sent.at(-1)!.url, "/prefix/api/tags");
});

test("A29: failed or incomplete pagination rejects, an empty list succeeds", async (t) => {
  let pages: [unknown, number?][] = [];
  const { base, sent } = await serve(t, (res) => {
    const [body, status] = pages.shift() ?? [{}, 500];
    json(res, body, status);
  });
  const discover = () => discoverModels({ kind: "Custom", base }, signal());
  const more = { data: [{ id: "a" }], has_more: true, last_id: "a" };
  for (const bad of [
    [[more], [{}, 500]],
    [[more], [more]],
    [[{ data: [], has_more: true }]],
    [[{ error: "no" }]],
    [[{ unexpected: true }]],
    [[{}, 403]],
  ] as [unknown, number?][][]) {
    pages = bad;
    await assert.rejects(discover(), ServiceError);
    assert.equal(pages.length, 0);
  }
  for (const [list, expected] of [
    [[[{}, 403]], "permission"],
    [[[more], [{}, 500]], "server"],
  ] as [[unknown, number?][], string][]) {
    pages = list;
    await assert.rejects(discover(), { category: expected });
  }
  pages = [[{ data: [] }]];
  assert.deepEqual(await discover(), []);
  assert.equal(sent.at(-1)!.headers.authorization, undefined);
  // A manually entered ID still generates when the list is unavailable.
  pages = [[chat("OK")]];
  assert.equal(
    await testConnection({ kind: "Custom", base, model: "manual", streaming: false }, signal()),
    "OK",
  );
});

test("A19: URLs are normalized and legacy or extended settings parse unchanged", () => {
  for (const suffix of [
    "/",
    "/responses",
    "/messages/",
    "/models",
    "/chat/completions/chat/completions",
    "/models/m:generateContent",
    "/models/m:streamGenerateContent?alt=sse",
  ])
    assert.equal(normalizeURL(" https://host/proxy/v1" + suffix), "https://host/proxy/v1", suffix);
  for (const bad of ["ftp://h", "https://u:p@h", "https://h?key=1", "https://h#x", "nope"])
    assert.throws(() => normalizeURL(bad));
  const legacy = { kind: "Ollama", base: "http://localhost:11434/v1", model: "m" } as const;
  assert.deepEqual(providerSchema.parse(legacy), legacy);
  const extended = { ...legacy, id: "i", name: "n", revision: "r", streaming: false };
  assert.deepEqual(providerSchema.parse(extended), extended);
  const at = (kind: Provider["kind"], model = "m") =>
    generationURL({ kind, base: "https://h/v1", model, streaming: false });
  assert.equal(at("OpenAI"), "https://h/v1/responses");
  assert.equal(at("Custom"), "https://h/v1/chat/completions");
  assert.equal(at("Claude"), "https://h/v1/messages");
  assert.equal(at("Gemini", "models/g-1"), "https://h/v1/models/g-1:generateContent");
  assert.equal(at("Gemini", "tunedModels/t"), "https://h/v1/tunedModels/t:generateContent");
  assert.equal(at("Gemini", "a/../b?x"), "https://h/v1/models/a%2F..%2Fb%3Fx:generateContent");
});

test("thinking is turned off, stepping down on HTTP 400, except for Custom or model default", async (t) => {
  type Body = { generationConfig?: { thinkingConfig: { thinkingLevel: string } } };
  const level = (seen: Seen) => (seen.body as Body).generationConfig?.thinkingConfig.thinkingLevel;
  const ok = { candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }] };
  const { base, sent } = await serve(t, (res, seen) => {
    const rejected = level(seen) === "minimal";
    res.writeHead(rejected ? 400 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(rejected ? { error: { message: "no" } } : ok));
  });
  const provider: Provider = { kind: "Gemini", base, apiKey: "k", model: "m", streaming: false };
  const run = async (input: Provider) => {
    sent.length = 0;
    await testConnection(input, AbortSignal.timeout(5000));
    return sent.map(level);
  };
  assert.deepEqual(await run(provider), ["minimal", "low"]);
  // The accepted level is remembered, so the rejected one is not sent again.
  assert.deepEqual(await run(provider), ["low"]);
  assert.deepEqual(await run({ ...provider, thinking: "high" }), ["high"]);
  assert.deepEqual(await run({ ...provider, thinking: "default" }), [undefined]);
  assert.deepEqual(thinkingOptions({ ...provider, kind: "Custom", thinking: "high" }), [{}]);
});
