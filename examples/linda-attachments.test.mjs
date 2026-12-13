import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { openAIReport } from "./openai-report.mjs";
import { attachments, references, withSources } from "./linda-attachments.mjs";

test("references are ordered, distinct, and limited to known workspace files", () => {
  const files = [{ name: "a.csv" }, { name: "b-v1.2.txt" }];
  assert.deepEqual(references("Compare @b-v1.2.txt, @a.csv and @b-v1.2.txt. Mail user@example.org", files), files.toReversed());
  assert.throws(() => references("Read @missing.csv", files), /Upload/);
});

test("only verified file contents reach the worker", async t => {
  let data;
  const server = createServer(async (request, response) => {
    if (request.method === "PUT") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      data = Buffer.concat(chunks);
      response.writeHead(201).end();
    } else response.end(data);
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/api/boards/work";
  const { upload, files } = attachments({ human: "test" }, () => {}, url);
  const status = code => code;
  for (const [name, bytes] of [["../test.csv", [1]], ["x.csv", [255]], ["x.txt", [0]], ["x.exe", [1]], ["x.md", []]]) {
    assert.equal(await upload(name, Buffer.from(bytes), status), 400);
  }
  const text = Buffer.from("A,B\nx,2");
  assert.equal(await upload("test.csv", text, status), 201);
  assert.equal(await upload("test.csv", text, status), 200);
  assert.equal(await upload("test.csv", Buffer.from("changed"), status), 409);
  assert.equal(files.length, 1);
  const read = withSources(url, "agent", context => context.files);
  const signal = new AbortController().signal;
  assert.deepEqual(await read({ files }, signal), [{ name: "test.csv", text: text.toString() }]);
  data = Buffer.from("modified");
  await assert.rejects(read({ files }, signal), /differs/);
  await assert.rejects(read({ files: [{ ...files[0], uri: "https://example.org/file" }] }, signal), /configured file directory/);
});

test("the live writer sends a labelled image with the request and keeps it out of the text prompt", async t => {
  const image = "data:image/png;base64,iVBORw0KGgo=";
  const name = "screenshot.png";
  const context = { task: "Describe @screenshot.png", files: [{ name, image: "image/png" }] };
  const answer = { report: "Example", instruction: "Check this." };
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const { input } = JSON.parse(options.body);
    assert.deepEqual(input, [{ role: "user", content: [
      { type: "input_text", text: JSON.stringify(context) },
      { type: "input_text", text: "Source image @screenshot.png" },
      { type: "input_image", image_url: image },
    ] }]);
    return Response.json({ status: "completed", output: [
      { type: "message", content: [{ type: "output_text", text: JSON.stringify(answer) }] },
    ] });
  });
  assert.deepEqual(await openAIReport("test")(context, new AbortController().signal, [{ name, image }]), answer);
});
