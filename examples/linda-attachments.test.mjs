import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { copyToBoard } from "./linda-report.mjs";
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
  const url = "http://127.0.0.1:8080/api/boards/work";
  t.mock.method(globalThis, "fetch", async () => new Response(data));
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const { upload, files, contents } = attachments({ human: "test" }, db, url);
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
  const [content] = await contents(files);
  const received = { ...files[0], content };
  assert.deepEqual(await read({ files: [received] }, signal), [{ name: "test.csv", text: text.toString() }]);
  await assert.rejects(read({ files: [{ ...received, content: "AA==" }] }, signal), /differs/);
  data = text;
  const published = [{ name: "test.csv", sha256: received.sha256, size: text.length, uri: "http://127.0.0.1:8080/files/work/test.csv" }];
  const legacyDB = new DatabaseSync(":memory:");
  t.after(() => legacyDB.close());
  const legacy = attachments({ human: "test", files: published }, legacyDB, url);
  assert.deepEqual(await legacy.read(legacy.files[0]), { text: text.toString() });
  db.prepare("UPDATE uploads SET content = ?").run(Buffer.from("modified"));
  assert.throws(() => restored.read(restored.files[0]), /differs/);
  assert.deepEqual(await legacy.contents(published), [content]);
  data = Buffer.from("modified");
  await assert.rejects(read({ files: published }, signal), /differs/);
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
  const url = "http://127.0.0.1:8080/api/boards/work";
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
  const digest = createHash("sha256").update(bytes).digest("hex");
  const copy = retry => copyToBoard(url, "test", "note.txt", bytes, digest, retry, signal);
  await assert.rejects(copy(false), /Lost reply/);
  assert.equal(await copy(true), uri);
  assert.equal(writes, 1);
});

test("a draft retry verifies the saved upload before posting its result", async t => {
  const { writeReport } = await import("./linda-report-worker.mjs");
  const boardURL = "http://127.0.0.1:8080/api/boards/drafts";
  const uri = "http://127.0.0.1:8080/files/drafts/draft.txt";
  let saved = "Different draft";
  let posts = 0;
  t.mock.method(globalThis, "fetch", async (address, options) => {
    assert.notEqual(options.method, "PUT");
    if (String(address) === uri) return new Response(saved);
    if (String(address) === "http://127.0.0.1:8080/files/drafts") return Response.json(["draft.txt"]);
    if (options.method === "POST") {
      posts++;
      assert.equal(JSON.parse(options.body).payload.report.uri, uri);
      return Response.json({ id: "2" });
    }
    return Response.json({ payload: { kind: "report-request", task: "Check", material: "Notes" } });
  });
  const retry = () => writeReport({ boardURL, boardToken: "test", taskId: "1", publicationId: "draft",
    signal: new AbortController().signal, retryUpload: true, generate: () => ({ report: "Draft", instruction: "Review" }) });
  await assert.rejects(retry(), /differs/);
  assert.equal(posts, 0);
  saved = "Draft";
  await retry();
  assert.equal(posts, 1);
});
