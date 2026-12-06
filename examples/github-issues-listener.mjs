import { createServer } from "node:http";
import { env } from "node:process";
import { githubIssuePost } from "../adapters/github-issues.mjs";
import { githubWebhook } from "../adapters/github-webhook.mjs";
import { Whiteboard } from "../shared/whiteboard.mjs";

const { BOARD_URL, BOARD_TOKEN, GITHUB_REPOSITORY, GITHUB_WEBHOOK_SECRET } = env;
if (!BOARD_URL || !BOARD_TOKEN || !/^[\w.-]+\/[\w.-]+$/.test(GITHUB_REPOSITORY ?? "")) {
  throw new Error("Set BOARD_URL, BOARD_TOKEN, and GITHUB_REPOSITORY=owner/repository.");
}
const board = new Whiteboard(BOARD_URL, BOARD_TOKEN);
const handler = githubWebhook({
  secret: GITHUB_WEBHOOK_SECRET,
  toPost: (event, data) => githubIssuePost(event, data, { repository: GITHUB_REPOSITORY }),
  post: board.post.bind(board),
});

createServer({ requestTimeout: 15_000, headersTimeout: 5_000 }, handler).listen(8767, "127.0.0.1");
