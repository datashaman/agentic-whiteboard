import { createHash } from "node:crypto";

const minute = 60_000;
const day = 1440 * minute;
const text = (s, max) => typeof s === "string" && s.trim() && !s.includes("\0") && s.length <= max;
const clock = zone => new Intl.DateTimeFormat("en-GB", {
  timeZone: zone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Only accept fields we actually interpret. In particular never broaden a proposed filter.
export function ruleSpec(raw) {
  if (!raw || !["schedule", "trigger"].includes(raw.kind) || raw.post?.kind !== "report-request" ||
      !text(raw.post.goal, 500) || Object.keys(raw.post).some(k => !["kind", "goal", "material"].includes(k)) ||
      (raw.post.material !== undefined && (typeof raw.post.material !== "string" || raw.post.material.includes("\0") ||
        Buffer.byteLength(raw.post.material) > 12000))) throw new Error("Provide a report goal and up to 12,000 bytes of notes.");
  if (raw.kind === "trigger") {
    const on = raw.on;
    if (!text(on?.kind, 80) || !/^[A-Za-z][\w.-]*$/.test(on.kind) ||
        /^(agent-|source-|schedule$|trigger$|report-request$|result$|acceptance$|workflow-event$)/.test(on.kind) ||
        (on.task !== undefined && !text(on.task, 500)) || (on.kind === "handoff-ready" && !on.task) ||
        Object.keys(on).some(k => k !== "kind" && k !== "task") ||
        Object.keys(raw).some(k => !["kind", "on", "post"].includes(k))) {
      throw new Error("Choose an external entry kind, or handoff-ready with an exact published goal.");
    }
    return { kind: raw.kind, on, post: raw.post };
  }
  if (Object.keys(raw).some(k => !["kind", "cron", "timezone", "post"].includes(k)) ||
      typeof raw.cron !== "string" || !/^(\*|[0-5]?\d) (\*|[01]?\d|2[0-3]) \* \* (\*|[0-6])$/.test(raw.cron)) {
    throw new Error("Use minute hour * * weekday, with numbers or * and Sunday as 0.");
  }
  if (!text(raw.timezone, 80)) throw new Error("Choose a time zone.");
  clock(raw.timezone);
  return { kind: raw.kind, cron: raw.cron, timezone: raw.timezone, post: raw.post };
}

// Coalesce downtime to one occurrence. Walk real minutes so nonexistent local times are skipped.
export function latestSlot(spec, since, now) {
  const [m, h, , , w] = spec.cron.split(" ");
  const format = clock(spec.timezone);
  for (let at = Math.floor(now / minute) * minute; at > Math.max(since, now - 8 * day); at -= minute) {
    const parts = Object.fromEntries(format.formatToParts(at).map(p => [p.type, p.value]));
    if ((m === "*" || +m === +parts.minute) && (h === "*" || +h === +parts.hour) &&
        (w === "*" || +w === weekdays.indexOf(parts.weekday))) return at;
  }
}

export function triggerWorker(db, board, { start, publications, priorRuns = [], now = Date.now }) {
  db.exec("CREATE TABLE IF NOT EXISTS triggers (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  const put = db.prepare("INSERT OR REPLACE INTO triggers VALUES (?, ?)");
  const rules = new Map();
  let cursor, polling, warning;
  for (const { id, data } of db.prepare("SELECT * FROM triggers").all()) {
    if (id === "cursor") cursor = data;
    else rules.set(id, JSON.parse(data));
  }
  function save(rule) {
    put.run(rule.id, JSON.stringify(rule));
    rules.set(rule.id, rule);
  }
  function started(rule, id) {
    const runs = [...rule.runs, id];
    save({ ...rule, runs, state: runs.length >= 30 ? "finished" : rule.state });
  }
  // Recover a crash after saving the workspace request but before counting it here.
  for (const { id, trigger } of priorRuns) {
    const rule = rules.get(trigger?.ruleId);
    if (rule && !rule.runs.includes(id)) started(rule, id);
  }
  function propose(id, spec, source) {
    if (rules.has(id)) return;
    save({ id, spec, source, state: "proposed", revision: 0, runs: [] });
  }
  function status(rule) {
    return ["active", "paused"].includes(rule.state) && now() >= rule.until ? "expired" : rule.state;
  }
  function offers(rule, observer) {
    if (observer) return status(rule) === "active" ? ["challenge"] : [];
    return { proposed: ["approve", "cancel"], active: ["pause", "cancel"], paused: ["resume", "cancel"] }[status(rule)] ?? [];
  }
  function view(observer = false) {
    return { warning, rules: Array.from(rules.values(), rule => {
      const { id, spec, until, runs, source, error, challenge } = rule;
      return {
        id, until, count: runs.length, state: status(rule),
        ...(observer ? { spec: { kind: spec.kind, cron: spec.cron, timezone: spec.timezone, event: spec.on?.kind } } :
          { spec, source, error, challenge }),
        actions: offers(rule, observer).map(action => ({
          action, method: "POST", href: "/triggers/" + id + "/" + rule.revision + "/" + action,
          inputs: action === "challenge" ? [{ name: "reason", type: "string", required: true }] : [],
        })),
      };
    }) };
  }
  function change(path, body, json, observer = false) {
    if (observer && !path.endsWith("/challenge")) return json(403, { error: "Observer access only." });
    if (path === "/triggers") {
      if (typeof body?.id !== "string" || !/^[a-f0-9-]{36}$/.test(body.id)) return json(400, { error: "Invalid proposal ID." });
      try {
        const spec = ruleSpec(body.spec);
        const prior = rules.get(body.id);
        if (prior && JSON.stringify(prior.spec) !== JSON.stringify(spec)) return json(409, { error: "This ID is already in use." });
        propose(body.id, spec);
      } catch (error) { return json(400, { error: error.message }); }
    } else {
      const [, , id, version, action] = path.split("/");
      const rule = rules.get(id);
      if (!rule || String(rule.revision) !== version || !offers(rule, observer).includes(action)) {
        return json(409, { error: "This trigger changed. Refresh its current actions." });
      }
      if (action === "challenge" && !text(body?.reason, 1000)) return json(400, { error: "Explain why this should be paused." });
      const at = now();
      const state = { challenge: "paused", approve: "active", pause: "paused", resume: "active", cancel: "cancelled" }[action];
      save({ ...rule, state, revision: rule.revision + 1, since: at, error: undefined,
        ...(action === "challenge" && { challenge: body.reason }),
        ...(action === "approve" && { approvedAt: at, until: at + 30 * day }) });
    }
    return json(200, {});
  }

  async function fire(rule, cause) {
    if (status(rule) !== "active" || cause.at <= rule.since || cause.path?.includes(rule.id)) return;
    const key = rule.id + ":" + (cause.entryId ?? cause.at);
    const id = createHash("sha256").update(key).digest("hex").slice(0, 36);
    if (rule.runs.includes(id)) return;
    const origin = { ...cause, ruleId: rule.id, proposedBy: rule.source, approvedAt: rule.approvedAt, path: [...(cause.path ?? []), rule.id] };
    try {
      // The workspace saves the run under this stable ID before yielding to a worker.
      await start(id, rule.spec.post, origin);
      started(rules.get(rule.id), id);
    } catch (error) {
      if (rules.get(rule.id) === rule) save({ ...rule, state: "paused", revision: rule.revision + 1, error: error.message });
    }
  }

  async function poll() {
    const at = now();
    for (const rule of rules.values()) {
      if (status(rule) !== "active") continue;
      if (rule.spec.kind === "schedule") {
        const slot = latestSlot(rule.spec, rule.since, at);
        if (slot) await fire(rule, { type: "schedule", at: slot, cron: rule.spec.cron, timezone: rule.spec.timezone });
        const current = rules.get(rule.id);
        if (current.revision === rule.revision && Math.floor(at / minute) > Math.floor(rule.since / minute)) {
          save({ ...current, since: Math.floor(at / minute) * minute });
        }
      } else if (rule.spec.on.kind === "handoff-ready") {
        for (const source of publications(rule.spec.on.task)) await fire(rules.get(rule.id), source);
      }
    }
    const batch = [];
    let page, next, newest;
    do {
      page = await board.history({ cursor: next });
      // Rules may have been approved while history was in flight.
      const kinds = new Set(["schedule", "trigger"]);
      for (const rule of rules.values()) if (rule.spec.on) kinds.add(rule.spec.on.kind);
      newest ??= page.events[0]?.id;
      const stop = page.events.findIndex(event => event.id === cursor);
      for (const event of stop < 0 ? page.events : page.events.slice(0, stop)) {
        if (event.operation === "post" && !event.entry.expired && !event.repostedFrom &&
            kinds.has(event.entry.payload.kind)) batch.push(event);
      }
      if (stop >= 0) break;
      next = page.nextCursor;
    } while (next);
    for (const event of batch.reverse()) {
      const { id, payload } = event.entry;
      if (["schedule", "trigger"].includes(payload.kind)) {
        let spec;
        try { spec = ruleSpec(payload); }
        catch { continue; }
        propose("entry-" + id, spec, { entryId: id, actor: event.actor });
        continue;
      }
      for (const rule of rules.values()) {
        const on = rule.spec.on;
        if (!on || on.kind === "handoff-ready" || payload.kind !== on.kind || (on.task && on.task !== payload.task)) continue;
        await fire(rule, { type: "event", at: Date.parse(event.at), entryId: id, kind: on.kind, actor: event.actor });
      }
    }
    if (newest && newest !== cursor) {
      put.run("cursor", newest);
      cursor = newest;
    }
  }
  return { change, view, async tick() {
    if (polling) return;
    polling = true;
    try { await poll(); warning = undefined; }
    catch { warning = "Trigger scan failed. The worker will retry automatically."; }
    finally { polling = false; }
  } };
}
