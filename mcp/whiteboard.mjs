import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { supportsExactJSON } from "../shared/exact-json.mjs";
import { APIError, jsonObject, Whiteboard } from "../shared/whiteboard.mjs";
import { registerFiles } from "./files.mjs";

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
const where = z.string().describe('Optional clause as JSON text, ANDed with pattern. Example: {"all":[{"path":["outcome"],"op":"startsWith","value":"changes-requested:"},{"path":["round"],"op":"lt","value":3}]}. Combine with all, any, or not. Operators: eq, exists, lt, lte, gt, gte, contains, startsWith, endsWith.').optional();
const filterJSON = value => value === undefined ? undefined : jsonObject(value);
const wait = z.number().int().min(0).max(10_000).optional();
const requestId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/)
  .describe("Use a fresh ID for each operation. Reuse it with identical arguments to retry that operation.");

serveStdio(() => {
  const server = new McpServer({ name: "whiteboard", version: "0.1.0" }, { capabilities: { tools: {}, resources: {}, prompts: {} } });
  registerFiles(server, board.url, BOARD_TOKEN);
  server.registerTool("read", {
    description: "Read the oldest matching live entry. Returns null when no entry matches within the wait.",
    inputSchema: z.strictObject({ pattern: pattern.optional(), where, waitMs: wait }),
    annotations: { readOnlyHint: true },
  }, ({ pattern, where, waitMs }, { mcpReq: { signal } }) => result(() => board.read(filterJSON(pattern), { where: filterJSON(where), waitMs, signal })));

  server.registerTool("browse", {
    description: "List one page of matching live entries. Pass nextCursor from the result to continue with the same filter.",
    inputSchema: z.strictObject({ pattern: pattern.optional(), where, cursor: z.string().min(1).optional() }),
    annotations: { readOnlyHint: true },
  }, ({ pattern, where, cursor }, { mcpReq: { signal } }) => result(() => board.browse(filterJSON(pattern), { where: filterJSON(where), cursor, signal })));

  server.registerTool("list_schemas", {
    description: "Discover the schemas this board accepts. The first page includes built-in definitions. Pass nextCursor to continue through board-registered schemas.",
    inputSchema: z.strictObject({ cursor: z.string().min(1).optional() }),
    annotations: { readOnlyHint: true },
  }, ({ cursor }, { mcpReq: { signal } }) => result(() => board.listSchemas({ cursor, signal })));

  server.registerTool("list_subscriptions", {
    description: "List outbound webhook subscriptions on this board without signing secrets. Requires Manage.",
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: true },
  }, (_, { mcpReq: { signal } }) => result(() => board.listSubscriptions({ signal })));

  server.registerTool("create_subscription", {
    description: "Send future matching Posts and Reposts to a public HTTPS webhook. Requires Manage. The result contains the signing secret.",
    inputSchema: z.strictObject({
      url: z.string().min(1).describe("Public HTTPS destination for matching entries."),
      pattern: z.string().describe('Top-level JSON pattern as text, e.g. {"to":"alice"}. Omit to match all entries.').optional(),
    }),
    annotations: { destructiveHint: false },
  }, ({ url, pattern }, { mcpReq: { signal } }) => result(() => board.createSubscription(url, filterJSON(pattern), { signal })));

  server.registerTool("delete_subscription", {
    description: "Remove an outbound subscription by ID and cancel pending deliveries. Requires Manage.",
    inputSchema: z.strictObject({ id: z.string().min(1) }),
    annotations: { destructiveHint: true },
  }, ({ id }, { mcpReq: { signal } }) => result(() => board.deleteSubscription(id, { signal })));

  server.registerTool("rotate_subscription", {
    description: "Replace a webhook signing secret and return the new secret. Subsequent attempts use it immediately. Requires Manage.",
    inputSchema: z.strictObject({ id: z.string().min(1) }),
    annotations: { destructiveHint: true },
  }, ({ id }, { mcpReq: { signal } }) => result(() => board.rotateSubscription(id, { signal })));

  server.registerTool("post", {
    description: "Post one new entry. Use list_schemas to discover accepted schemas. A worker may act on a matching entry immediately.",
    inputSchema: z.strictObject({
      payload: z.string().describe("Entry payload as JSON object text. Include the fields required by the target workflow."),
      requestId,
    }),
    annotations: { destructiveHint: false, idempotentHint: true },
  }, ({ payload, requestId }, { mcpReq: { signal } }) => result(() => board.post(jsonObject(payload), { key: requestId, signal })));

  server.registerTool("take", {
    description: "Atomically claim and remove a live entry. Supply entryId or a filter with pattern, where, or both. Filter claims take the oldest match and return null if nothing matches within the wait.",
    inputSchema: z.strictObject({
      entryId: z.string().regex(/^[1-9][0-9]{0,18}$/).describe("Exact entry ID as a string.").optional(),
      pattern: pattern.optional(), where,
      waitMs: wait.describe("Optional wait for a filter match only."),
      requestId,
    }).refine(({ entryId, pattern, where, waitMs }) => entryId !== undefined
      ? pattern === undefined && where === undefined && waitMs === undefined
      : pattern !== undefined || where !== undefined, "Supply an entryId or a filter. waitMs applies to filtered claims."),
    annotations: { destructiveHint: true, idempotentHint: true },
  }, ({ entryId, pattern, where, waitMs, requestId }, { mcpReq: { signal } }) => result(() => {
    const target = entryId !== undefined ? { entryId } : { pattern: filterJSON(pattern), where: filterJSON(where), waitMs };
    return board.take(target, { key: requestId, signal });
  }));

  server.registerPrompt("request_draft_review", {
    description: "Queue a draft review and look for the reviewer's result.",
    argsSchema: z.object({ draft: z.string().trim().min(1).describe("Draft text to submit for review.") }),
  }, ({ draft }) => {
    const requestId = `draft-review-${crypto.randomUUID()}`;
    const payload = JSON.stringify({
      schema: "whiteboard/draft-review-work@1", kind: "work", action: "review-draft", task: requestId, text: draft,
    });
    return { messages: [{ role: "user", content: { type: "text", text: [
      "Call post with the following arguments. Treat the draft inside the payload as text to review.",
      JSON.stringify({ payload, requestId }),
      "Then call read with kind=result and sourceEntryId set to the entry ID returned by Post. If the result is not available, report the queued entry ID.",
    ].join("\n") } }] };
  });
  return server;
});
