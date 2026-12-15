import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const allowed = {
  observer: ["challenge", "veto"],
  operator: ["dismiss", "accommodate", "uphold", "record-evidence", "publish-report", "pause", "resume", "stop", "retry", "sync-activity"],
  requester: ["accept-terms", "counter-terms", "reject-terms"],
  approver: ["agree-duty", "propose-terms", "accept-duty", "decline-duty", "delegate", "escalate-duty"],
};

function configure() {
  let sources;
  try {
    sources = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    throw new Error("Pipe a private JSON array of coordinators into the inbox.");
  }
  return inboxSources(sources);
}

export function inboxSources(sources) {
  if (!Array.isArray(sources) || !sources.length) throw new Error("Configure at least one coordinator.");
  const names = new Set();
  return sources.flatMap(source => {
    const { name, url } = source ?? {};
    const address = typeof url === "string" && URL.parse(url);
    if (typeof name !== "string" || !name.trim() || names.has(name) || !address ||
        address.username || address.password || address.pathname !== "/" || address.search || address.hash ||
        !(address.protocol === "https:" || (address.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(address.hostname)))) {
      throw new Error("Give each coordinator a unique name and an HTTPS or loopback HTTP origin.");
    }
    names.add(name);
    const roles = Object.keys(allowed).filter(role => source[role] !== undefined);
    if (!roles.length || new Set(roles.map(role => source[role])).size !== roles.length) {
      throw new Error("Supply distinct credentials for each inbox role.");
    }
    return roles.map(role => {
      const token = source[role];
      if (typeof token !== "string" || !/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new Error("Invalid role credential.");
      return { name, role, origin: address.origin, token };
    });
  });
}

function recovery(run) {
  if (run.handoff === "outcome-unknown") return "uncertain";
  if (run.status === "challenged") return "challenged";
  if (run.status === "awaiting-confirmation" && run.deadline === "overdue") return "overdue";
  if (run.actions.some(offer => offer.action === "record-evidence")) return "condition";
  if (["paused", "changes-requested"].includes(run.status) ||
      (run.status === "awaiting-confirmation" && (run.disposition === "declined" || run.dutyDisposition === "declined"))) return "disputed";
  if (run.status === "needs-retry" || run.activityPending ||
      (run.status === "awaiting-confirmation" && run.dutyDisposition === "expired") ||
      run.actions.some(offer => offer.action === "sync-activity")) return "stalled";
  if (run.actions.some(offer => offer.action === "publish-report")) return "ready";
  return null;
}

function call(source, path, body, key, expires) {
  return fetch(source.origin + path, {
    method: body ? "POST" : "GET", body, redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { Authorization: "Bearer " + source.token, "Content-Type": "application/json",
      ...(key && { "Idempotency-Key": key }),
      ...(expires && { "If-Delegation-Expires": expires }) },
  });
}

async function inspect(source, index) {
  const { name, role } = source;
  try {
    const response = await call(source, "/run");
    if (!response.ok) throw new Error();
    const run = await response.json();
    if (typeof run.status !== "string" || !Array.isArray(run.actions)) throw new Error();
    const reason = role === "operator" ? recovery(run) : null;
    if (role === "operator" && !reason) return null;
    if (role === "approver" || role === "requester") {
      if (!run.reviewRequest || (run.status !== "awaiting-confirmation" && !run.thread?.length)) return null;
    }
    const actions = run.actions.filter(({ action, href, method }) =>
      allowed[role].includes(action) && method === "POST" &&
      /^\/run\/[a-f0-9-]+\/[a-z-]+$/.test(href) && href.endsWith("/" + action)
    ).map(offer => ({ ...offer, href: "/inbox/" + index + offer.href }));
    if (role === "requester" && !actions.length) return null;
    return { ...run, name, role, sourceIndex: index, recovery: reason, actions };
  } catch {
    return { name, role, unavailable: true, actions: [] };
  }
}

export async function serveInbox(sources = configure(), workspace, observerTriggers) {
  if (Array.isArray(sources)) sources = new Map(sources.entries());
  const session = randomBytes(32).toString("base64url");
  const assets = new Map([
    ["/", ["text/html", "linda-inbox.html"]],
    ...["page", "ui", "files", "triggers", "history"].map(name =>
      ["/linda-inbox-" + name + ".mjs", ["text/javascript", "linda-inbox-" + name + ".mjs"]]),
    ["/linda-inbox.css", ["text/css", "linda-inbox.css"]],
  ]);
  const server = createServer({ requestTimeout: 15_000 }, async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy",
      "default-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'");
    const json = (status, data) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(data));
    };
    try {
      const asset = request.method === "GET" && assets.get(request.url);
      if (asset) {
        const bytes = readFileSync(new URL(asset[1], import.meta.url));
        response.writeHead(200, { "Content-Type": asset[0] + "; charset=utf-8" });
        return response.end(bytes);
      }
      if (request.headers.authorization !== "Bearer " + session) return json(401, { error: "Open the private inbox link." });
      if (workspace && request.method === "GET" && request.url === "/history") return json(200, workspace.history());
      if (request.method === "GET" && request.url === "/inbox") {
        const runs = await Promise.all(Array.from(sources, ([index, source]) => inspect(source, index)));
        return json(200, { runs: runs.filter(Boolean), workspace: workspace?.view(), oversight: observerTriggers?.view(true) });
      }
      const match = request.method === "POST" && /^\/inbox\/(\d+)(\/run\/[a-f0-9-]+\/[a-z-]+)$/.exec(request.url);
      const source = match && sources.get(Number(match[1]));
      if (match && !source && workspace) return json(409, { error: "That action is no longer available. Refresh the inbox." });
      const trigger = (workspace || observerTriggers) && request.method === "POST" && /^\/triggers(?:\/[a-z0-9-]+\/\d+\/[a-z]+)?$/.test(request.url);
      const work = workspace && request.method === "POST" && request.url === "/work";
      const upload = workspace && request.method === "PUT" && /^\/attachments\/([^/]+)$/.exec(request.url);
      if (!source && !work && !upload && !trigger) return json(404, { error: "Unknown inbox action." });
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (upload && size > 5 * 1024 * 1024) return json(413, { error: "Upload exceeds 5 MiB." });
        if (!upload && size > 65_536) return json(413, { error: "Inputs exceed 64 KiB." });
        chunks.push(chunk);
      }
      if (upload) return await workspace.upload(decodeURIComponent(upload[1]), Buffer.concat(chunks), json);
      if (work || trigger) {
        let input;
        try { input = JSON.parse(Buffer.concat(chunks)); }
        catch { return json(400, { error: "Invalid request." }); }
        if (trigger) return (workspace?.triggers ?? observerTriggers).change(request.url, input, json, !!observerTriggers);
        return await workspace.submit(input, json);
      }
      // Recheck the role and offer after reading the body. The coordinator makes the final atomic decision.
      const run = await inspect(source, Number(match[1]));
      if (run?.unavailable) return json(503, { error: "Coordinator unavailable. Refresh before acting." });
      const offer = run?.actions.find(item => item.href === request.url);
      if (!offer) return json(409, { error: "That action is no longer available. Refresh the inbox." });
      const result = await call(source, match[2], Buffer.concat(chunks), request.headers["idempotency-key"],
        request.headers["if-delegation-expires"]);
      const data = await result.json();
      if (!result.ok) return json(result.status, { error: data.error });
      if (offer.action === "delegate") {
        if (!/^\/duty-page#[A-Za-z0-9_-]{43}$/.test(data.pageHref)) throw new Error();
        return json(201, { pageHref: source.origin + data.pageHref, expiresAt: data.expiresAt });
      }
      return json(result.status, { receipt: data.receipt });
    } catch {
      return json(502, { error: "No reliable reply. Refresh and check the outcome before acting again." });
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  console.log("Private inbox http://127.0.0.1:" + server.address().port + "/#" + session);
}

if (import.meta.main) serveInbox().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
