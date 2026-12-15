import { randomBytes } from "node:crypto";
import { imageLimit, references, sourcesNote } from "./linda-attachments.mjs";
import { invite } from "./linda-agents.mjs";
import { selectScope, describeScope, scopeDigest } from "./linda-scope.mjs";

const secret = () => randomBytes(32).toString("base64url");

function note(job, message) {
  job.events.push({ at: new Date().toISOString(), message });
}

const appendix = check => "\n\nIndependent check · Table checker\n" + check;

function say(job, action, message, speaker) {
  (job.dialogue ??= []).push({ version: job.reports.length, at: new Date().toISOString(), action, message, speaker });
}

function earlyControls(job) {
  if (job.source || job.hold === "cancelled" || job.pending) return [];
  if (job.hold) return ["resume", "cancel"];
  return job.refusal ? ["assign", "cancel"] : ["pause", "assign", "cancel"];
}

export function requestLifecycle({ jobs, save, advance, connect, agents, occupied, recipient, human, files, read, signal }) {
  const active = new Set(jobs.filter(job => !job.closedReview && job.hold !== "cancelled"));
  const running = new Map();

  function status(agent) {
    if (Date.parse(agent.expiresAt) <= Date.now()) return "offline";
    return occupied.has(agent.agent) ? "busy" : "available";
  }

  async function tick(job) {
    if (["ask", "denied"].includes(job.permission?.scope)) return;
    if (running.has(job.id) || job.dispute || job.error || job.question || job.refusal || job.hold || signal.aborted) return;
    const controller = new AbortController();
    running.set(job.id, controller);
    try {
      await advance(job, AbortSignal.any([controller.signal, signal]));
      if (job.closedReview) active.delete(job);
    } catch (error) {
      if (controller.signal.aborted || signal.aborted || job.refusal || job.permission?.scope === "ask") return;
      job.error = error.message;
      note(job, "Interrupted · " + error.message);
      save(job);
    } finally {
      running.delete(job.id);
    }
  }

  async function discuss(job, agent, json) {
    const permission = job.permission;
    const proposal = describeScope(permission.offer);
    const controller = new AbortController();
    running.set(job.id, controller);
    job.version++;
    const disclosure = { label: permission.label, instance: agent.instance, proposal, attemptedAt: new Date().toISOString() };
    (job.disclosures ??= []).push(disclosure);
    permission.reply = "No confirmed reply. You can ask again.";
    save(job);
    json(202, { id: job.id });
    try {
      const answer = await invite(human, agent.instance, { proposal }, AbortSignal.any([controller.signal, signal]));
      controller.signal.throwIfAborted();
      const text = answer.request ?? answer.limitation;
      if (typeof text !== "string" || !text.trim() || text.length > 1000 || text.includes("\0")) throw new Error();
      disclosure.repliedAt = new Date().toISOString();
      permission.reply = text;
      if (answer.request === undefined) permission.limitation = text;
      note(job, permission.label + " · " + text);
      job.version++;
      save(job);
    } catch {
      // The durable unconfirmed state also covers a lost reply or restart.
    } finally {
      running.delete(job.id);
    }
  }

  async function submit(input, json, trigger) {
    if (input?.action === "preview") {
      const file = files.find(file => file.name === input.name);
      if (!file) return json(404, { error: "Unknown source file." });
      return json(200, await read(file));
    }
    const valid = text => typeof text === "string" && !text.includes("\0");
    if (typeof input?.id !== "string" || !/^[a-f0-9-]{36}$/.test(input.id)) return json(400, { error: "Invalid request ID." });
    let job = jobs.find(item => item.id === input.id);
    const target = input.agent ?? "";
    if (target !== "" && !agents.has(target)) return json(400, { error: "Unknown agent." });
    const independent = input.action === "start" ? input.independent === true : job?.independent;
    if (independent && target && agents.get(target).capability !== "report") {
      return json(400, { error: "Choose a report writer for an independent check." });
    }
    const localOnly = input.action === "start" ? input.localOnly === true : job?.localOnly;
    if (localOnly && target && recipient(agents.get(target))) return json(400, { error: "Choose a local agent." });
    if (input.action === "start") {
      if (!valid(input.goal) || !input.goal.trim() || input.goal.length > 500 ||
          !valid(input.material) || Buffer.byteLength(input.material) > 12000) {
        return json(400, { error: "Include a goal and at most 12,000 bytes of source text." });
      }
      let selected;
      try { selected = references(input.goal, files); }
      catch (error) { return json(400, { error: error.message }); }
      if (selected.length > 5 || selected.reduce((sum, file) => sum + (file.image ? 0 : file.size), Buffer.byteLength(input.material)) > 12000) {
        return json(400, { error: "Use up to five files and 12,000 bytes in total including pasted material." });
      }
      if (selected.reduce((sum, file) => sum + (file.image ? file.size : 0), 0) > imageLimit) {
        return json(400, { error: "Use up to 5 MiB of images per request." });
      }
      if (job) return (job.original ?? job).goal === input.goal && (job.original ?? job).material === input.material && job.invited === target && !!job.localOnly === localOnly && !!job.independent === independent
        ? json(200, { id: job.id }) : json(409, { error: "This request ID is already in use." });
      job = { id: input.id, trigger, startedAt: new Date().toISOString(), name: "#" + (jobs.length + 1) + " " + (input.goal.length > 80 ? input.goal.slice(0, 79) + "…" : input.goal),
        version: 0, privateDrafts: true, localOnly, independent, files: selected, invited: target, agent: target, events: [],
        goal: input.goal, material: input.material, calls: 0, clarifications: [], reports: [],
        credentials: { requester: secret(), approver: secret(), operator: secret() } };
      jobs.push(job);
    } else {
      if (!job || job.closedReview || input.revision !== job.version || job.hold === "cancelled") return json(409, { error: "Refresh this request." });
      const permission = job.permission;
      if (input.action === "revoke" && ["once", "request"].includes(permission?.scope)) {
        note(job, "You revoked permission for " + permission.label + ".");
        delete job.permission;
        // Stop an outstanding dispatch, but let cached drafts finish local checks and publication.
        if (running.has(job.id) && !job.pending && !job.unchecked && occupied.get(job.agent) === job.id) {
          running.get(job.id).abort();
          job.error = "Permission revoked. A call already sent may still finish. Retry to ask again.";
        }
      } else if (earlyControls(job).includes(input.action)) {
        running.get(job.id)?.abort();
        if (running.has(job.id)) delete job.error;
        if (["assign", "cancel"].includes(input.action)) {
          delete job.permission;
          delete job.unchecked;
          delete job.dispute;
          delete job.correction;
        }
        if (input.action === "assign") {
          job.agent = target;
          delete job.writer;
          delete job.error;
          delete job.question;
          delete job.refusal;
          note(job, target ? "You invited " + agents.get(target).name + "." : "You opened the request to available agents.");
        } else {
          if (input.action === "cancel") job.cancelledAt = new Date().toISOString();
          job.hold = { pause: "paused", cancel: "cancelled" }[input.action];
          note(job, "You " + (job.hold ?? "resumed") + " the request.");
        }
      } else if (running.has(job.id) && permission?.offer && input.action === "deny") {
        running.get(job.id).abort();
        permission.scope = "denied";
        note(job, "You stopped negotiating with " + permission.label + ".");
      } else if (running.has(job.id) || job.hold) return json(409, { error: "Refresh this request." });
      else if (permission?.scope === "ask" && ["select", "discuss", "agree", "once", "request", "deny"].includes(input.action)) {
        const agent = agents.get(job.agent);
        if (input.action !== "deny" && (!agent || recipient(agent)?.key !== permission.key || status(agent) === "offline")) {
          delete job.permission;
          job.version++;
          save(job);
          return json(409, { error: "The worker changed or went offline. Refresh to check the new request." });
        }
        if (input.action === "select") {
          if (job.limited || job.source || job.correction) return json(409, { error: "This request already started." });
          let offer;
          try { offer = await selectScope(job, input, read); }
          catch (error) { return json(400, { error: error.message }); }
          if (job.version !== input.revision) return json(409, { error: "Refresh this request." });
          permission.offer = offer;
          delete permission.limitation;
          delete permission.reply;
        } else if (input.action === "discuss") {
          if (!permission.request || !permission.offer || permission.limitation) return json(409, { error: "Refresh this proposal." });
          return discuss(job, agent, json);
        } else if (input.action === "agree") {
          if (!permission.offer || permission.request && !permission.limitation ||
              input.digest !== scopeDigest(permission.key, permission.offer, permission.limitation)) {
            return json(409, { error: "Review the current proposal before agreeing." });
          }
          if (!job.limited) {
            const { purpose, material, files } = permission.offer;
            job.original = { goal: job.goal, material: job.material, files: job.files };
            job.goal = purpose;
            job.material = material;
            job.files = files;
            job.limited = true;
          }
          permission.digest = input.digest;
          permission.scope = "once";
          permission.grantedAt = new Date().toISOString();
          note(job, "You agreed to one limited attempt by " + permission.label + " · " + job.goal);
          delete permission.offer;
        } else {
          if (input.action !== "deny" && (permission.request || permission.offer || job.limited)) {
            return json(409, { error: "Agree to the previewed selection first." });
          }
          permission.scope = input.action === "deny" ? "denied" : input.action;
          if (input.action !== "deny") permission.grantedAt = new Date().toISOString();
          const choice = { once: " for one attempt.", request: " for this request, including revisions.", deny: "." };
          note(job, (input.action === "deny" ? "You refused disclosure to " : "You allowed disclosure to ") + permission.label + choice[input.action]);
        }
      } else if (permission?.scope === "denied" && input.action === "reconsider") {
        note(job, "You reopened the sharing decision for " + permission.label + ".");
        delete job.permission;
      } else if (job.dispute && ["revise", "keep"].includes(input.action)) {
        const { round, output, check } = job.dispute;
        if (job.source) {
          const run = await (await connect(job)).read();
          if (job.version !== input.revision || run.roundId !== round ||
              !run.actions.some(offer => offer.action === "replace-report" && offer.method === "POST")) {
            return json(409, { error: "This revision is no longer available. Refresh the inbox." });
          }
        }
        if (input.action === "revise") {
          if (job.calls >= 4 || !valid(input.note) || !input.note.trim() || input.note.length > 1000) {
            return json(400, { error: "A revision needs a remaining writer attempt and a note up to 1,000 characters." });
          }
          const suffix = appendix(check) + sourcesNote(job.files);
          job.correction = { draft: output.report.slice(0, -suffix.length), note: input.note.trim() };
          say(job, "request-changes", job.correction.note, "You requested a correction");
        } else {
          job.pending = job.dispute;
          say(job, "keep", "Send both totals to the reviewer. The disagreement is still open.", "You");
        }
        delete job.dispute;
      } else if (input.action === "answer" && job.question && valid(input.answer) && input.answer.trim() && input.answer.length <= 2000) {
        note(job, "You answered · " + input.answer);
        job.clarifications.push({ question: job.question, answer: input.answer });
        delete job.question;
      } else if (input.action === "retry" && job.error && input.calls === job.calls) {
        note(job, "You retried the request.");
        delete job.error;
      } else return json(409, { error: "That action is no longer available." });
      job.version++;
    }
    save(job);
    if (job.hold === "cancelled") active.delete(job);
    else {
      active.add(job);
      void tick(job);
    }
    return json(202, { id: job.id });
  }

  return { submit, active, running, tick, status };
}

export { secret, note, say, appendix, earlyControls };
