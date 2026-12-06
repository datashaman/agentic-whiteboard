import { createServer } from "node:http";
import { linearWebhook } from "../adapters/linear-webhook.mjs";
import { Whiteboard } from "../shared/whiteboard.mjs";

const { BOARD_URL, BOARD_TOKEN, LINEAR_WEBHOOK_SECRET, LINEAR_TEAM_ID, LINEAR_LABEL_ID } = process.env;
if (!BOARD_URL || !BOARD_TOKEN) throw new Error("Set BOARD_URL and BOARD_TOKEN.");
const board = new Whiteboard(BOARD_URL, BOARD_TOKEN, { timeoutMs: 1800 });
const handler = linearWebhook({
  secret: LINEAR_WEBHOOK_SECRET, teamId: LINEAR_TEAM_ID, labelId: LINEAR_LABEL_ID,
  post: board.post.bind(board),
});
createServer({ requestTimeout: 15_000, headersTimeout: 5_000 }, handler).listen(8768, "127.0.0.1");
