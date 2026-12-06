import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { githubIssuePost } from "./github-issues.mjs";
import { githubWebhook } from "./github-webhook.mjs";

test("a signed issue opening posts only the triage fields and preserves the retry key", async t => {
  const secret = "test signing key";
  const posts = [];
  const handler = githubWebhook({
    secret,
    toPost: (event, data) => githubIssuePost(event, data, { repository: "example/project" }),
    post: async (payload, { key }) => {
      if (payload.issue === 99) throw new Error("Board unavailable");
      posts.push({ payload, key });
    },
  });
  const server = createServer(handler).listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const opened = {
    action: "opened",
    repository: { full_name: "Example/Project" },
    issue: { number: 7, title: "Wrong total", body: "Stored in GitHub" },
  };

  async function send(data = opened, signingKey = secret) {
    const body = JSON.stringify(data);
    const signature = "sha256=" + createHmac("sha256", signingKey).update(body).digest("hex");
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/github", {
      method: "POST",
      headers: { "x-github-event": "issues", "x-hub-signature-256": signature },
      body,
    });
    return response.status;
  }

  assert.equal(await send(), 202);
  assert.equal(await send(), 202);
  assert.equal(await send({ ...opened, action: "closed" }), 202);
  assert.equal(await send({ ...opened, repository: { full_name: "other/project" } }), 202);
  assert.equal(await send(opened, "wrong secret"), 401);
  assert.equal(await send({ ...opened, issue: { ...opened.issue, number: "7" } }), 400);
  assert.equal(await send({ ...opened, issue: { ...opened.issue, number: 99 } }), 503);

  const entry = {
    payload: {
      schema: "board/github-issue-triage@1", kind: "work", action: "issue-triage",
      repository: "example/project", issue: 7, task: "example/project#7",
      title: "Wrong total", url: "https://github.com/example/project/issues/7",
    },
    key: "github-issue-opened:example/project:7",
  };
  assert.deepEqual(posts, [entry, entry]);
});
