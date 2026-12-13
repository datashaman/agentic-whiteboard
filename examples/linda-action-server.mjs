import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const digest = value => createHash("sha256").update(value).digest("hex");
const tokenFormat = /^[A-Za-z0-9_-]{32,256}$/;
const dutyAssets = new Map([
  ["/duty-page", ["text/html; charset=utf-8", readFileSync(new URL("./linda-duty.html", import.meta.url))]],
  ["/duty-page.js", ["text/javascript; charset=utf-8", readFileSync(new URL("./linda-duty-page.mjs", import.meta.url))]],
]);

async function readInputs(request, fields) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= 65_536) chunks.push(chunk);
  }
  if (size > 65_536) return { status: 413, error: "The action body exceeds 64 KiB." };
  let body;
  try {
    body = size === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return { status: 400, error: "Send a JSON object." };
  }
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(name => !fields.some(field => field.name === name)) ||
      fields.some(({ name, required }) => (required || Object.hasOwn(body, name)) &&
        (typeof body[name] !== "string" || !body[name].trim() || body[name].includes("\0")))) {
    return { status: 400, error: "Provide the advertised inputs as nonempty strings." };
  }
  return { body };
}

export function lockCoordinator(db) {
  try {
    // Hold the database lock through network requests and release it when the process exits.
    db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
  } catch (error) {
    if (error.errcode === 5) throw new Error("Another process has the coordinator database open.");
    throw error;
  }
}

export async function serveLindaActions(db, {
  onDelegate, thread, credentials: auth,
  boardToken, requester, observer, port, definitions, delegatedAction, dutyAlternatives = [], current: readCurrent,
  prepare, validate, apply, publish, publication, report,
}) {
  const operator = auth?.operator ?? process.env.LINDA_OPERATOR_TOKEN ?? "";
  const approver = auth?.approver ?? process.env.LINDA_APPROVER_TOKEN ?? "";
  const tokens = { operator, approver };
  if (requester !== undefined) tokens.requester = requester;
  if (observer !== undefined) tokens.observer = observer;
  const credentials = Object.values(tokens);
  if (!credentials.every(token => tokenFormat.test(token)) || new Set([boardToken, ...credentials]).size !== credentials.length + 1) {
    throw new Error("Set distinct workflow credentials (32–256 URL-safe characters), separate from BOARD_TOKEN.");
  }
  const roles = Object.entries(tokens).map(([role, token]) => [role, digest(token)]);
  const actions = {
    ...definitions,
    delegate: { role: "approver", inputs: [{ name: "instruction", type: "string", required: true }] },
  };
  db.exec(`
    CREATE TABLE IF NOT EXISTS linda_duties (
      digest TEXT PRIMARY KEY, id TEXT NOT NULL, href TEXT NOT NULL, instruction TEXT NOT NULL,
      expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS linda_action_receipts (
      digest TEXT NOT NULL, key TEXT NOT NULL, request TEXT NOT NULL, receipt TEXT NOT NULL,
      PRIMARY KEY (digest, key)
    );
  `);
  const findDuty = db.prepare("SELECT * FROM linda_duties WHERE digest = ? AND expires > ?");
  const unusedDuty = db.prepare("SELECT expires FROM linda_duties WHERE href = ? AND used = 0");
  const dutyHref = roundId => "/run/" + roundId + "/" + delegatedAction;
  const current = role => readCurrent(roundId => unusedDuty.get(dutyHref(roundId))?.expires, role);
  const findReceipt = db.prepare("SELECT request, receipt FROM linda_action_receipts WHERE digest = ? AND key = ?");
  let busy = false;

  function actorFor(hash) {
    if (!hash) return;
    for (const [role, secret] of roles) {
      if (timingSafeEqual(Buffer.from(hash), Buffer.from(secret))) return { role, label: role };
    }
    const duty = findDuty.get(hash, Date.now());
    if (duty) return { role: "external", label: "external:" + duty.id, duty };
  }

  function canUseDuty(duty, href, name) {
    return duty.href === href || (dutyAlternatives.includes(name) &&
      href === duty.href.slice(0, -delegatedAction.length) + name);
  }

  function offers(state, actor) {
    const available = state.available.includes(delegatedAction) ? [...state.available, "delegate"] : state.available;
    return available.flatMap(action => {
      const { role, inputs, keyed, whilePublishing } = actions[action];
      if (busy && !whilePublishing) return [];
      const href = "/run/" + (state.actionScope ?? state.roundId) + "/" + action;
      if (actor.duty ? !canUseDuty(actor.duty, href, action) || actor.duty.used : actor.role !== role) return [];
      return [{ action, href, method: "POST", inputs, ...(keyed && { idempotencyKey: true }) }];
    });
  }

  function view(actor) {
    const { available, actionScope, ...state } = current(actor.role);
    if (state.reviewRequest && thread) state.thread = thread(actor.role);
    return { ...state, ...(busy && { publishing: true }), actions: offers({ ...state, available, actionScope }, actor) };
  }

  function atomic(work) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function issueDuty(roundId, instruction, dueAt) {
    const secret = randomBytes(32).toString("base64url");
    const href = dutyHref(roundId);
    const now = Date.now();
    const expires = Math.min(now + 60 * 60 * 1000, dueAt ? Date.parse(dueAt) : Infinity);
    db.prepare("DELETE FROM linda_action_receipts WHERE digest IN (SELECT digest FROM linda_duties WHERE expires <= ?)").run(now);
    db.prepare("DELETE FROM linda_duties WHERE expires <= ?").run(now);
    db.prepare("DELETE FROM linda_duties WHERE href = ? AND used = 0").run(href);
    db.prepare("INSERT INTO linda_duties (digest, id, href, instruction, expires) VALUES (?, ?, ?, ?, ?)")
      .run(digest(secret), randomUUID(), href, instruction, expires);
    return { token: secret, href: "/duty", pageHref: "/duty-page#" + secret, expiresAt: new Date(expires).toISOString() };
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 5_000 }, async (request, response) => {
    const json = (status, body) => {
      if (status === 401) response.setHeader("WWW-Authenticate", "Bearer");
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify(body));
    };
    const unauthorized = { status: 401, error: "A valid workflow credential is required." };
    const presented = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(request.headers.authorization ?? "")?.[1];
    const identity = presented && digest(presented);
    try {
      const asset = request.method === "GET" && dutyAssets.get(request.url);
      if (asset) {
        response.writeHead(200, {
          "Content-Type": asset[0], "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        });
        return response.end(asset[1]);
      }
      const actor = actorFor(identity);
      if (!actor) return json(401, unauthorized);
      if (request.method === "GET" && request.url === "/run") {
        return actor.duty ? json(403, { error: "Use the duty URL for this token." }) : json(200, view(actor));
      }
      if (request.method === "GET" && (request.url === "/duty" || request.url === "/duty/report")) {
        if (!actor.duty) return json(403, { error: "A duty credential is required." });
        const available = offers(current(), actor);
        if (actor.duty.used) return json(401, unauthorized);
        if (!available.length) return json(409, { error: "This duty is no longer available." });
        const attachment = typeof report === "function" ? report() : report;
        if (request.url === "/duty/report") {
          if (!attachment?.download) return json(404, { error: "No report download is available." });
          const file = await attachment.download().catch(() => null);
          if (!file) {
            return json(502, { error: "The report is unavailable. Ask the person who sent this duty." });
          }
          const active = actorFor(identity);
          if (!active?.duty || !offers(current(), active).length) return json(409, { error: "This duty is no longer available." });
          if (request.headers["x-text-preview"] && file.length > 65536) {
            return json(413, { error: "Download the report to read it in full." });
          }
          response.writeHead(200, {
            "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="' + attachment.filename + '"',
            "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
          });
          return response.end(file);
        }
        const artifact = attachment && { href: attachment.href, filename: attachment.filename, sha256: attachment.sha256, separatePublication: attachment.separatePublication };
        return json(200, { instruction: actor.duty.instruction, expiresAt: new Date(actor.duty.expires).toISOString(),
          actions: available, artifact });
      }
      const name = request.method === "POST" && /^\/run\/[\da-f-]+\/([a-z-]+)$/.exec(request.url)?.[1];
      if (!name || !Object.hasOwn(actions, name)) return json(404, { error: "Action not found." });
      const definition = actions[name];
      if (actor.duty ? !canUseDuty(actor.duty, request.url, name) : actor.role !== definition.role) {
        return json(403, { error: "This credential cannot perform that action." });
      }
      const key = request.headers["idempotency-key"];
      if (definition.keyed && (typeof key !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(key))) {
        return json(400, { error: "Send an Idempotency-Key of 1–128 URL-safe characters." });
      }
      const { body, error, status } = await readInputs(request, definition.inputs);
      if (error) return json(status, { error });
      const requestId = digest(JSON.stringify([request.url, Object.entries(body).sort()]));
      let prepared;
      if (definition.prepare && !actor.duty?.used && !findReceipt.get(identity, key)) {
        if (!offers(current(), actor).some(offer => offer.href === request.url)) {
          return json(409, { ...(actor.duty ? {} : view(actor)), error: "That action is no longer available." });
        }
        prepared = await prepare(body, name);
      }
      const outcome = atomic(() => {
        const caller = actorFor(identity);
        if (!caller) return unauthorized;
        const prior = definition.keyed && findReceipt.get(identity, key);
        if (prior) {
          return prior.request === requestId ? { receipt: JSON.parse(prior.receipt) } :
            { status: 409, error: "This idempotency key already belongs to a different request." };
        }
        if (caller.duty?.used) return unauthorized;
        const state = current();
        if (!offers(state, caller).some(offer => offer.href === request.url)) {
          return { status: 409, error: "That action is no longer available." };
        }
        if (prepared?.error) return prepared;
        const invalid = validate?.(body, name, state);
        if (invalid) return invalid;
        if (name === "delegate") {
          const expected = request.headers["if-delegation-expires"];
          if (expected !== undefined && expected !== (state.activeDelegation?.expiresAt ?? "none")) {
            return { status: 409, error: "The review link changed. Check the current invitation before replacing it." };
          }
          if (state.terms?.status === "agreed" && body.instruction !== state.reviewRequest) {
            return { status: 409, error: "Use the agreed review instructions." };
          }
          const duty = issueDuty(state.actionScope ?? state.roundId, body.instruction, state.terms?.dueAt);
          onDelegate?.();
          return { duty };
        }
        if (!definition.keyed) return { publish: true };
        const receipt = { action: name, roundId: state.roundId, actor: caller.label,
          ...apply(name, body, caller.label, prepared) };
        db.prepare("INSERT INTO linda_action_receipts VALUES (?, ?, ?, ?)")
          .run(identity, key, requestId, JSON.stringify(receipt));
        if (caller.duty) db.prepare("UPDATE linda_duties SET used = 1 WHERE digest = ?").run(identity);
        return { receipt, publish: definition.publish };
      });
      if (outcome.error) return json(outcome.status, { ...(actor.duty ? {} : view(actor)), error: outcome.error });
      if (outcome.duty) return json(201, outcome.duty);

      let failure = false;
      if (outcome.publish && !busy) {
        busy = true;
        try {
          await publish(name);
        } catch (error) {
          console.error(error.message);
          failure = true;
        } finally {
          busy = false;
        }
      }
      const result = actor.duty ? {} : view(actor);
      if (outcome.receipt) {
        const entries = definition.publish ? publication(outcome.receipt) : {};
        result.receipt = { ...outcome.receipt, ...entries };
        return json(entries ? 200 : 202, result);
      }
      if (failure) result.error = "The coordinator could not finish. Check the available actions.";
      return json(failure ? 502 : 200, result);
    } catch (error) {
      console.error(error.message);
      if (response.headersSent) return response.destroy();
      return json(500, { error: "The coordinator could not complete the request." });
    }
  }).listen(port, "127.0.0.1");
  await once(server, "listening");
  if (auth) return server;
  console.log("Workflow at http://127.0.0.1:" + server.address().port + "/run");
  await once(server, "close");
}
