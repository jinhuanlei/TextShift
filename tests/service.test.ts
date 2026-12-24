import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { generate, listModels, readStream, testConnection } from "../src/service";
import { Provider } from "../src/config";

const frame = (content: string, finish_reason: string | null = null) =>
  "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason }] }) + "\r\n\r\n";
const done = "data: [DONE]\n\n";

test("A02: local model discovery, refresh, manual model and isolated connection test", async (t) => {
  const sent: { url: string; body: unknown; authorization?: string }[] = [];
  const tags = [{ name: "tiny:1" }];
  const server = createServer(async (req, res) => {
    const url = req.url!;
    if (url === "/api/tags") return res.end(JSON.stringify({ models: tags }));
    if (url === "/custom/v1/models") return res.end(JSON.stringify({ data: [{ id: "foo" }, { id: "foo" }] }));
    if (url === "/manual/models") return res.writeHead(404).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    sent.push({ url, body: JSON.parse(body), authorization: req.headers.authorization });
    if (url.startsWith("/blocked")) return res.writeHead(401).end("Private details");
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    if (url.startsWith("/empty")) return res.end(done);
    res.write(frame("O"));
    res.end(frame("K", "stop") + done);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const signal = AbortSignal.timeout(5000);
  assert.deepEqual(await listModels("Ollama", base + "/v1", signal), ["tiny:1"]);
  tags.push({ name: "new:2" });
  assert.deepEqual(await listModels("Ollama", base + "/v1", signal), ["tiny:1", "new:2"]);
  assert.deepEqual(await listModels("Custom", base + "/custom/v1", signal), ["foo"]);
  await assert.rejects(listModels("Custom", base + "/manual", signal), /not found/);
  assert.equal(sent.length, 0);
  const provider: Provider = { kind: "Custom", model: "team/model:latest", base: base + "/manual" };
  assert.equal(await testConnection(provider, signal), "OK");
  assert.deepEqual(sent[0], {
    url: "/manual/chat/completions",
    authorization: undefined,
    body: {
      model: provider.model,
      stream: true,
      messages: [{ role: "user", content: "Reply with OK." }],
    },
  });
  const pieces: string[] = [];
  await generate(provider, [{ role: "user", content: "input" }], signal, (text) => pieces.push(text));
  assert.deepEqual(pieces, ["O", "OK"]);
  await assert.rejects(testConnection({ ...provider, base: base + "/empty" }, signal), /no text/);
  await assert.rejects(
    testConnection({ ...provider, base: base + "/blocked" }, signal),
    /Authentication required/,
  );
  assert.equal(await testConnection(provider, signal), "OK");
});

function stream(text: string) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of new TextEncoder().encode(text)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
}
test("Stream decoder preserves split Unicode and excludes reasoning", async () => {
  const input =
    'data: {"choices":[{"delta":{"reasoning":"internal"}}]}\n\n' +
    frame("Hello ") +
    frame("你好", "stop") +
    done;
  assert.equal(await readStream(stream(input), () => {}), "Hello 你好");
});
test("Truncated, empty, malformed and server error streams cannot be copied as successful results", async () => {
  for (const bad of [
    frame("half"),
    frame("text", "length") + done,
    frame("  ") + done,
    "data: invalid\n\n",
    'data: {"error":"oops"}\n\n' + done,
  ]) {
    await assert.rejects(readStream(stream(bad), () => {}));
  }
});
