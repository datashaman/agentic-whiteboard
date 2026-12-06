import assert from "node:assert/strict";
import { test } from "node:test";
import { githubReviewPost, reviewPost } from "./github-review-event.mjs";

const settings = { repository: "example/project", reviewer: "maintainer" };
const base = "a".repeat(40);
const head = "b".repeat(40);
const pr = { draft: false, base: { sha: base }, head: { sha: head } };
const request = {
  action: "review_requested",
  repository: { full_name: settings.repository },
  requested_reviewer: { login: settings.reviewer },
  number: 42,
  pull_request: { ...pr, body: "A description that stays in GitHub" },
};

const adapt = (data = request, event = "pull_request") => githubReviewPost(event, data, settings);

test("a review request posts only the job fields and shares the manual submission key", () => {
  const post = adapt();
  assert.deepEqual(post, reviewPost(settings.repository, "42", base, head));
  assert.deepEqual(post, {
    payload: {
      kind: "work", action: "pr-review", repository: settings.repository, task: "example/project#42",
      title: "Review example/project #42", number: "42", base, head,
    },
    key: `pr-review:example/project:42:${base}:${head}`,
  });
  assert.notEqual(adapt({ ...request, pull_request: { ...pr, head: { sha: "c".repeat(40) } } }).key, post.key);
});

test("unrelated GitHub deliveries are ignored", () => {
  assert.equal(adapt(request, "issues"), null);
  assert.equal(adapt({ ...request, action: "synchronize" }), null);
  assert.equal(adapt({ ...request, repository: { full_name: "other/project" } }), null);
  assert.equal(adapt({ ...request, requested_reviewer: { login: "other" } }), null);
  assert.equal(adapt({ ...request, pull_request: { ...pr, draft: true } }), null);
});

test("matching deliveries require a numeric PR number and two full commit IDs", () => {
  assert.throws(() => adapt({ ...request, number: "42" }), TypeError);
  assert.throws(() => adapt({ ...request, number: -42 }), TypeError);
  assert.throws(() => adapt({ ...request, pull_request: { ...pr, head: { sha: [head] } } }), TypeError);
  assert.throws(() => adapt({ ...request, pull_request: { ...pr, base: { sha: "abc" } } }), TypeError);
});
