import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Provider } from "../src/provider";
import { ollamaCapability, testConnection } from "../src/service";

test("Only a confirmed non-completion model is unsupported, and it is never generated with", async (t) => {
  const sent: { url: string; body: string; authorization?: string }[] = [];
  const answers: Record<string, unknown> = {
    embed: { capabilities: ["embedding"] },
    chat: { capabilities: ["completion", "tools"] },
    old: {},
    empty: { capabilities: [] },
  };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    sent.push({ url: req.url!, body, authorization: req.headers.authorization });
    const { model } = JSON.parse(body) as { model: string };
    if (req.url!.endsWith("/chat/completions")) return res.writeHead(500).end();
    if (model === "moved") return res.writeHead(307, { Location: "/elsewhere" }).end();
    if (model === "broken") return res.end("not JSON");
    if (model === "slow") return;
    if (!answers[model]) return res.writeHead(404).end();
    res.end(JSON.stringify(answers[model]));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const provider: Provider = {
    kind: "Ollama",
    base: `http://127.0.0.1:${address.port}/prefix/v1/`,
    model: "embed",
    apiKey: "fake-key",
  };
  const signal = AbortSignal.timeout(10000);
  const show = (model: string) => ollamaCapability({ ...provider, model }, signal);

  assert.equal(await show("embed"), "unsupported");
  assert.deepEqual(sent[0], {
    url: "/prefix/api/show",
    body: '{"model":"embed"}',
    authorization: "Bearer fake-key",
  });
  await assert.rejects(testConnection(provider, signal), /cannot generate text/);
  assert.equal(sent.length, 1);

  assert.equal(await show("chat"), "text");
  for (const model of ["old", "empty", "missing", "broken", "moved"])
    assert.equal(await show(model), "unknown", model);
  assert.ok(sent.every((request) => request.url === "/prefix/api/show"));

  await ollamaCapability({ ...provider, apiKey: undefined, model: "chat" }, signal);
  assert.equal(sent.at(-1)!.authorization, undefined);
  const before = sent.length;
  assert.equal(await ollamaCapability({ ...provider, kind: "Custom" }, signal), "unknown");
  assert.equal(sent.length, before);

  const caller = new AbortController();
  const pending = ollamaCapability({ ...provider, model: "slow" }, caller.signal);
  caller.abort();
  await assert.rejects(pending, { name: "AbortError" });

  answers.embed = { capabilities: ["embedding"] };
  assert.equal(await show("embed"), "unsupported");
  delete answers.embed;
  assert.equal(await show("embed"), "unknown");
  // An unknown result lifts the refusal, so the request reaches the generation endpoint.
  await assert.rejects(testConnection(provider, signal));
  assert.equal(sent.at(-1)!.url, "/prefix/v1/chat/completions");

  // A model pulled again with completion support is usable after the next check.
  answers.embed = { capabilities: ["completion"] };
  assert.equal(await show("embed"), "text");
});
