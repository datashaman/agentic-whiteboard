import assert from "node:assert/strict";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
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
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const { upload, files, share } = attachments({ human: "test" }, db, url);
  const status = code => code;
  for (const [name, bytes] of [["../test.csv", [1]], ["x.csv", [255]], ["x.txt", [0]], ["x.exe", [1]], ["x.md", []]]) {
    assert.equal(await upload(name, Buffer.from(bytes), status), 400);
  }
  const text = Buffer.from("A,B\nx,2");
  assert.equal(await upload("test.csv", text, status), 201);
  assert.equal(await upload("test.csv", text, status), 200);
  assert.equal(await upload("test.csv", Buffer.from("changed"), status), 409);
  assert.equal(files.length, 1);
  assert.equal(data, undefined);
  const restored = attachments({ human: "test" }, db, url);
  assert.deepEqual(restored.read(restored.files[0]), { text: text.toString() });
  const read = withSources(url, "agent", context => context.files);
  const signal = new AbortController().signal;
  const published = await share(files, signal);
  assert.deepEqual(await read({ files: published }, signal), [{ name: "test.csv", text: text.toString() }]);
  const legacyDB = new DatabaseSync(":memory:");
  t.after(() => legacyDB.close());
  const legacy = attachments({ human: "test", files: published }, legacyDB, url);
  assert.deepEqual(await legacy.read(legacy.files[0]), { text: text.toString() });
  db.prepare("UPDATE uploads SET content = ?").run(Buffer.from("modified"));
  assert.throws(() => restored.read(restored.files[0]), /differs/);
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

test("a lost upload reply is recovered from the board without sending the file twice", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const url = "http://127.0.0.1:8080/api/boards/work";
  const open = () => attachments({ human: "test" }, db, url);
  const initial = open();
  const bytes = Buffer.from("original");
  const signal = new AbortController().signal;
  let uri, writes = 0;
  t.mock.method(globalThis, "fetch", async (address, options) => {
    if (options.method === "PUT") {
      writes++;
      uri = String(address);
      assert.deepEqual(options.body, bytes);
      throw new Error("Lost reply");
    }
    if (String(address) === uri) return new Response(bytes);
    assert.equal(String(address), "http://127.0.0.1:8080/files/work");
    return Response.json([uri.split("/").at(-1)]);
  });
  await initial.upload("note.txt", bytes, code => code);
  await assert.rejects(initial.share(initial.files, signal), /Lost reply/);
  const restored = open();
  assert.ok(restored.files[0].uploading);
  const [file] = await restored.share(restored.files, signal);
  assert.equal(file.uri, uri);
  assert.equal(open().files[0].uri, uri);
  assert.equal(writes, 1);
});
