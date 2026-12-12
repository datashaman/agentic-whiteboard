import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

assert(process.argv[2], "Pass the path to a built whiteboard executable.");
const binary = resolve(process.argv[2]);
const cwd = await mkdtemp(join(tmpdir(), "whiteboard-mcp-"));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "DATABASE_URL" && !key.startsWith("WHITEBOARD_")));
const cli = (...args) => execFileSync(binary, args, { cwd, env, encoding: "utf8", timeout: 5_000 });
const client = new Client({ name: "whiteboard-smoke-test", version: "0.1.0" });
const script = name => fileURLToPath(new URL(name, import.meta.url));
let processExit, server;

try {
  cli("board", "create", "review", "Review");
  const schemaPath = join(cwd, "schema.json");
  await writeFile(schemaPath, '{"id":"board/mcp-demo@1","definition":{"type":"object","required":["exact"],"properties":{"exact":{"const":9007199254740993}}}}');
  cli("schemas", "register", "review", schemaPath);
  cli("schemas", "strict", "review", "on");
  const { token } = JSON.parse(cli("access", "issue", "review", "MCP client", "read,post"));
  const worker = JSON.parse(cli("access", "issue", "review", "Reviewer", "take,post")).token;
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = `127.0.0.1:${socket.address().port}`;
  await new Promise(resolve => socket.close(resolve));
  const BOARD_URL = `http://${address}/api/boards/review`;
  server = spawn(binary, ["serve"], { cwd, env: { ...env, WHITEBOARD_ADDR: address }, stdio: "inherit" });
  processExit = once(server, "close");
  processExit.catch(() => {});
  const startup = AbortSignal.timeout(5_000);
  for (;;) {
    const response = await fetch(BOARD_URL, { signal: startup }).catch(error => {
      if (error.cause?.code !== "ECONNREFUSED") throw error;
    });
    if (response) {
      await response.body.cancel();
      assert.equal(response.status, 401);
      break;
    }
    assert.equal(server.exitCode, null);
    await delay(50, undefined, { signal: startup });
  }

  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [script("whiteboard.mjs")], env: { BOARD_URL, BOARD_TOKEN: token },
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    "browse", "create_subscription", "delete_subscription", "list_files", "list_schemas",
    "list_subscriptions", "post", "read", "rotate_subscription", "take",
  ]);
  assert.equal(tools.find(tool => tool.name === "take").annotations.destructiveHint, true);
  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map(prompt => prompt.name), ["request_draft_review"]);
  const prompt = await client.getPrompt({ name: "request_draft_review", arguments: { draft: "The draft is ready." } });
  const suggested = JSON.parse(prompt.messages[0].content.text.split("\n")[1]);
  assert.match(suggested.requestId, /^draft-review-/);
  assert.equal(JSON.parse(suggested.payload).text, "The draft is ready.");
  const call = async (name, args) => {
    const output = await client.callTool({ name, arguments: args });
    assert.ok(!output.isError, JSON.stringify(output.content));
    return output.content[0].text;
  };
  const catalogText = await call("list_schemas", {});
  const catalog = JSON.parse(catalogText);
  assert.ok(catalog.builtInSchemas.some(schema => schema.id === "whiteboard/draft-review-work@1"));
  assert.deepEqual(catalog.schemas.map(schema => schema.id), ["board/mcp-demo@1"]);
  assert.match(catalogText, /"const":9007199254740993/);
  const schema = catalog.schemas[0].id;
  const custom = await call("post", { payload: `{"schema":${JSON.stringify(schema)},"exact":9007199254740993}`, requestId: "catalog-post" });
  assert.match(custom, /"exact":9007199254740993/);
  const exactTake = { entryId: JSON.parse(custom).id, requestId: "claim-custom" };
  const unauthorizedTake = await client.callTool({ name: "take", arguments: exactTake });
  assert.equal(unauthorizedTake.isError, true);
  assert.match(unauthorizedTake.content[0].text, /403/);
  const pattern = '{"kind":"result","task":"mcp-demo"}';
  assert.equal(await call("read", { pattern }), "null");
  const invalid = await client.callTool({ name: "post", arguments: { payload: "[]", requestId: "invalid" } });
  assert.equal(invalid.isError, true);
  const post = {
    payload: '{"schema":"whiteboard/draft-review-work@1","kind":"work","action":"review-draft","task":"mcp-demo","text":"The Gate is ready.","exact":9007199254740993}',
    requestId: "mcp-demo-review",
  };
  const posted = await call("post", post);
  assert.match(posted, /"exact":9007199254740993/);
  assert.equal(JSON.parse(await call("post", post)).id, JSON.parse(posted).id);

  await promisify(execFile)(process.execPath, [script("../examples/draft-review-worker.mjs"), "reviewer"], {
    cwd, env: { ...env, BOARD_URL, BOARD_TOKEN: worker }, timeout: 5_000,
  });
  const where = '{"path":["title"],"op":"endsWith","value":"review"}';
  const review = JSON.parse(await call("read", { where }));
  assert.equal(review.payload.sourceEntryId, JSON.parse(posted).id);
  const page = JSON.parse(await call("browse", { pattern, where }));
  assert.deepEqual(page.entries.map(entry => entry.id), [review.id]);

  const filename = "review notes #1.txt";
  const uploaded = await fetch(`http://${address}/files/review/${encodeURIComponent(filename)}`, {
    method: "PUT", headers: { Authorization: `Bearer ${token}` }, body: "Ready for review.",
  });
  assert.equal(uploaded.status, 201);
  const { content } = await client.callTool({ name: "list_files", arguments: {} });
  assert.equal(content[0].type, "resource_link");
  assert.equal(content[0].name, filename);
  assert.match(content[0].description, /\/files\/review\/review%20notes%20%231\.txt$/);
  const { resources } = await client.listResources();
  assert.deepEqual(resources.map(resource => resource.uri), [content[0].uri]);
  const { contents } = await client.readResource({ uri: content[0].uri });
  assert.equal(contents[0].text, "Ready for review.");
  const large = Buffer.alloc(1024 * 1024 + 1, 0x61);
  const download = `http://${address}/files/review/large.bin`;
  const upload = await fetch(download, {
    method: "PUT", headers: { Authorization: `Bearer ${token}` }, body: large,
  });
  assert.equal(upload.status, 201);
  await assert.rejects(client.readResource({ uri: "whiteboard://files/review/large.bin" }), error =>
    error.message.includes("1 MiB") && error.message.includes(download));
  const streamed = await fetch(download, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(streamed.status, 200);
  assert.deepEqual(Buffer.from(await streamed.arrayBuffer()), large);
  await assert.rejects(client.readResource({ uri: "whiteboard://files/other/review.txt" }));
  await assert.rejects(client.readResource({ uri: "whiteboard://files/review/a%2Fb.txt" }));
  const workerClient = new Client({ name: "whiteboard-file-permission-test", version: "0.1.0" });
  try {
    await workerClient.connect(new StdioClientTransport({
      command: process.execPath, args: [script("whiteboard.mjs")], env: { BOARD_URL, BOARD_TOKEN: worker },
    }));
    const ambiguous = await workerClient.callTool({ name: "take", arguments: { ...exactTake, pattern: "{}" } });
    assert.equal(ambiguous.isError, true);
    assert.match(ambiguous.content[0].text, /Supply an entryId or a filter/);
    for (let attempt = 0; attempt < 2; attempt++) {
      const claimed = await workerClient.callTool({ name: "take", arguments: exactTake });
      assert.ok(!claimed.isError, claimed.content[0].text);
      assert.equal(JSON.parse(claimed.content[0].text).id, exactTake.entryId);
    }
    const filteredTake = await workerClient.callTool({ name: "take", arguments: { where, requestId: "claim-review" } });
    assert.ok(!filteredTake.isError, filteredTake.content[0].text);
    assert.equal(JSON.parse(filteredTake.content[0].text).id, review.id);
    assert.equal(await call("read", { pattern }), "null");
    const denied = await workerClient.callTool({ name: "list_files", arguments: {} });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /403/);
    await assert.rejects(workerClient.readResource({ uri: content[0].uri }), /403/);
  } finally {
    await workerClient.close();
  }
  const denied = await client.callTool({ name: "list_subscriptions", arguments: {} });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /403/);
  const manager = JSON.parse(cli("access", "issue", "review", "Manager", "manage")).token;
  const managerClient = new Client({ name: "subscription-manager", version: "0.1.0" });
  await managerClient.connect(new StdioClientTransport({
    command: process.execPath, args: [script("whiteboard.mjs")], env: { BOARD_URL, BOARD_TOKEN: manager },
  }));
  try {
    const manage = async (name, args = {}) => {
      const value = await managerClient.callTool({ name, arguments: args });
      assert.ok(!value.isError, value.content[0].text);
      return value.content[0].text;
    };
    const url = "https://relay.example.com/inbox";
    const fromCLI = JSON.parse(cli("subscriptions", "create", "review", url, '{"to":"alice"}'));
    assert.ok(fromCLI.secret);
    assert.deepEqual(JSON.parse(await manage("list_subscriptions")), [{ id: fromCLI.id, url, pattern: { to: "alice" } }]);
    const creation = await manage("create_subscription", { url, pattern: '{"priority":9007199254740993}' });
    assert.match(creation, /"priority":9007199254740993/);
    const fromMCP = JSON.parse(creation);
    assert.ok(fromMCP.secret);
    const list = cli("subscriptions", "list", "review");
    assert.match(list, /"priority":9007199254740993/);
    assert.ok(!list.includes("secret"));
    assert.deepEqual(new Set(JSON.parse(list).map(subscription => subscription.id)), new Set([fromCLI.id, fromMCP.id]));
    const rotatedCLI = JSON.parse(cli("subscriptions", "rotate", "review", fromCLI.id)).secret;
    const rotatedMCP = JSON.parse(await manage("rotate_subscription", { id: fromMCP.id })).secret;
    assert.ok(rotatedCLI && rotatedCLI !== fromCLI.secret);
    assert.ok(rotatedMCP && rotatedMCP !== fromMCP.secret);
    await manage("delete_subscription", { id: fromCLI.id });
    cli("subscriptions", "delete", "review", fromMCP.id);
    assert.equal(await manage("list_subscriptions"), "[]");
  } finally {
    await managerClient.close();
  }
  console.log("MCP review handoff, file resources, and outbound subscription parity passed.");
} finally {
  await client.close();
  server?.kill();
  await processExit;
  await rm(cwd, { recursive: true, force: true });
}
