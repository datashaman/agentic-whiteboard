import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { supportsExactJSON } from "../shared/exact-json.mjs";
import { APIError, jsonObject, Whiteboard } from "../shared/whiteboard.mjs";

const { BOARD_URL, BOARD_TOKEN } = process.env;
if (!supportsExactJSON()) throw new Error("Use Node.js 22 or later.");
if (!BOARD_URL || !URL.canParse(BOARD_URL) || !BOARD_TOKEN?.trim()) {
  throw new Error("Set BOARD_URL to an absolute board API URL and set BOARD_TOKEN.");
}
const board = new Whiteboard(BOARD_URL, BOARD_TOKEN);

async function result(run) {
  try {
    const data = await run();
    return { content: [{ type: "text", text: JSON.stringify(data) }] };
  } catch (error) {
    const text = error instanceof APIError
      ? `Whiteboard HTTP ${error.status}${error.code ? ` (${error.code})` : ""}. ${error.message}`
      : error.message;
    return { isError: true, content: [{ type: "text", text }] };
  }
}

const pattern = z.string().describe('JSON object as text. Use {} to match any live entry, or e.g. {"kind":"result","task":"draft-demo"}.');

serveStdio(() => {
  const server = new McpServer({ name: "whiteboard", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.registerTool("whiteboard_read", {
    description: "Read the oldest matching live entry. Returns null when no entry matches within the wait.",
    inputSchema: z.strictObject({ pattern, waitMs: z.number().int().min(0).max(10_000).optional() }),
    annotations: { readOnlyHint: true },
  }, ({ pattern, waitMs }, { mcpReq: { signal } }) => result(() => board.read(jsonObject(pattern), { waitMs, signal })));

  server.registerTool("whiteboard_browse", {
    description: "List one page of matching live entries. Pass nextCursor from the result to continue with the same pattern.",
    inputSchema: z.strictObject({ pattern, cursor: z.string().min(1).optional() }),
    annotations: { readOnlyHint: true },
  }, ({ pattern, cursor }, { mcpReq: { signal } }) => result(() => board.browse(jsonObject(pattern), { cursor, signal })));

  server.registerTool("whiteboard_post", {
    description: "Post one new entry. A worker may act on it immediately if it matches the worker's pattern.",
    inputSchema: z.strictObject({
      payload: z.string().describe("Entry payload as JSON object text. Include the fields required by the target workflow."),
      requestId: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).describe("Use a fresh ID for each intended Post. Reuse that ID and identical payload when retrying it."),
    }),
    annotations: { destructiveHint: false, idempotentHint: true },
  }, ({ payload, requestId }, { mcpReq: { signal } }) => result(() => board.post(jsonObject(payload), { key: requestId, signal })));
  return server;
});
