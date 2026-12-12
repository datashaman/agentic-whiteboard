import { randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { parseExactJSON } from "../shared/exact-json.mjs";
import { draftHandoff } from "./draft-review-text.mjs";

const inputsFor = {
  retry: [],
  approve: [],
  "request-changes": [
    { name: "reason", type: "string", required: true },
    { name: "text", type: "string", required: false },
  ],
};

async function readInputs(request, fields) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= 65_536) chunks.push(chunk);
  }
  if (size > 65_536) return { error: "The action body exceeds 64 KiB.", status: 413 };
  let body;
  try {
    body = size === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return { error: "Send a JSON object.", status: 400 };
  }
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(name => !fields.some(field => field.name === name)) ||
      fields.some(({ name, required }) => (required || Object.hasOwn(body, name)) &&
        (typeof body[name] !== "string" || !body[name].trim() || body[name].includes("\0")))) {
    return { error: "Provide the advertised inputs as nonempty strings.", status: 400 };
  }
  return { body };
}

export async function serveDraftActions(db, token, port, finishDraft) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS draft_decisions (
      result_id TEXT PRIMARY KEY, revision_id TEXT NOT NULL, action TEXT NOT NULL, reason TEXT
    );
  `);
  const readRun = db.prepare("SELECT * FROM draft_run WHERE singleton = 1");
  const decisionFor = db.prepare("SELECT action FROM draft_decisions WHERE result_id = ?");
  let busy = false;

  function view(run) {
    const decision = run.result_id && decisionFor.get(run.result_id);
    const status = busy ? "running" : decision ? "approved" : run.result_id ? "awaiting-approval" : "needs-retry";
    const available = status === "needs-retry" ? ["retry"] :
      status === "awaiting-approval" ? ["approve", "request-changes"] : [];
    return {
      roundId: run.request_id,
      status,
      resultEntryId: run.result_id,
      revisionEntryId: run.result_input ? JSON.parse(run.result_input).sourceEntryId : null,
      actions: available.map(action => ({
        action, href: "/run/" + run.request_id + "/" + action, method: "POST", inputs: inputsFor[action],
      })),
    };
  }

  function decide(run, state, action, input) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const added = db.prepare(`INSERT INTO draft_decisions (result_id, revision_id, action, reason)
        SELECT result_id, ?, ?, ? FROM draft_run WHERE singleton = 1 AND request_id = ? AND result_id = ?
        ON CONFLICT(result_id) DO NOTHING`)
        .run(state.revisionEntryId, action, input.reason ?? null, run.request_id, run.result_id);
      if (added.changes && action === "request-changes") {
        const previous = parseExactJSON(run.review_input);
        const revision = draftHandoff({
          id: state.revisionEntryId,
          payload: { ...previous, text: input.text ?? previous.text },
        }, true);
        // This round starts from the reviewed artifact, so there is no queued draft to take.
        db.prepare(`UPDATE draft_run SET request_id = ?, draft_id = '', review_input = ?,
          result_input = NULL, result_id = NULL WHERE singleton = 1`)
          .run(randomUUID(), JSON.stringify(revision));
      }
      db.exec("COMMIT");
      return added.changes !== 0;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  const credential = Buffer.from("Bearer " + token);
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 5_000 }, async (request, response) => {
    const json = (status, body) => {
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify(body));
    };
    const authorization = Buffer.from(request.headers.authorization ?? "");
    if (authorization.length !== credential.length || !timingSafeEqual(authorization, credential)) {
      response.setHeader("WWW-Authenticate", "Bearer");
      return json(401, { error: "The coordinator token is required." });
    }

    try {
      if (request.method === "GET" && request.url === "/run") return json(200, view(readRun.get()));
      const route = request.method === "POST" && /^\/run\/([\da-f-]+)\/(retry|approve|request-changes)$/.exec(request.url);
      if (!route) return json(404, { error: "Action not found." });
      const [, , action] = route;
      const { body, error, status } = await readInputs(request, inputsFor[action]);
      if (error) return json(status, { error });

      const run = readRun.get();
      const state = view(run);
      const conflict = () => json(409, { ...view(readRun.get()), error: "That action is no longer available." });
      if (!state.actions.some(offer => offer.href === request.url)) return conflict();
      if (action !== "retry" && !decide(run, state, action, body)) return conflict();
      if (action === "approve") return json(200, view(readRun.get()));

      busy = true;
      try {
        await finishDraft(readRun.get());
      } catch (error) {
        console.error(error.message);
        busy = false;
        return json(502, { ...view(readRun.get()), error: "The coordinator could not finish the review." });
      } finally {
        busy = false;
      }
      return json(200, view(readRun.get()));
    } catch (error) {
      console.error(error.message);
      return json(500, { error: "The coordinator could not complete the request." });
    }
  }).listen(port, "127.0.0.1");
  await once(server, "listening");
  console.log("Draft run at http://127.0.0.1:" + server.address().port + "/run");
  await once(server, "close");
}
