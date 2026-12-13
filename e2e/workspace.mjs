import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { receiveSources } from "../examples/linda-agents.mjs";
import { exchange } from "../examples/linda-exchange.mjs";
import { Whiteboard } from "../shared/whiteboard.mjs";
import { chromium, expect } from "@playwright/test";

const file = resolve(process.argv[2]);
const live = process.argv[3] === "--live";
const script = fileURLToPath(new URL("../examples/linda-workspace.mjs", import.meta.url));
const cwd = await mkdtemp(join(tmpdir(), "linda-workspace-"));
const { OPENAI_API_KEY, ...browserEnv } = process.env;
const browser = await chromium.launch({ env: browserEnv });
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const timeout = live ? 60_000 : 15_000;
let child, step, link, observer;
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const done = once(child, "exit");
  child.kill();
  await done;
}
async function restart(oversight = false) {
  await stop();
  child = spawn(process.execPath, [script, file, ...(live ? ["--live"] : []), ...(oversight ? ["--oversight"] : [])], {
    cwd, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...(live && { OPENAI_API_KEY }) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout, signal: AbortSignal.timeout(10_000) });
  const output = lines[Symbol.asyncIterator]();
  const line = (await output.next()).value;
  observer = (await output.next()).value.split(" ").at(-1);
  let monitor;
  if (oversight) {
    assert.match((await output.next()).value, /Independent observer/);
    monitor = (await output.next()).value.split(" ").at(-1);
  }
  lines.close();
  link = new URL(line.split(" ").at(-1));
  assert.equal((await fetch(link.origin + "/work", { method: "POST" })).status, 401);
  await page.goto(link.href);
  await expect(page.getByText("New request", { exact: true }).first()).toBeVisible();
  return monitor;
}

async function checkLateReplies() {
  await stop();
  const token = JSON.parse(execFileSync(file, ["access", "issue", "work", "Independent writer", "read,post,take"], {
    cwd: join(cwd, ".whiteboard/workspace/offline"), encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  })).token;
  await restart();
  const headers = () => ({ Authorization: "Bearer " + link.hash.slice(1) });
  const snapshot = () => fetch(link.origin + "/inbox", { headers: headers() }).then(response => response.json());
  const submit = body => fetch(link.origin + "/work", { method: "POST", headers: headers(), body: JSON.stringify(body) });
  const board = new Whiteboard((await snapshot()).runs[0].publicationBoard, token);
  const inventory = async () => {
    const response = await fetch(new URL("/files/work", board.url), { headers: { Authorization: "Bearer " + token } });
    assert.equal(response.status, 200);
    return (await response.json()).filter(name => name.endsWith(".csv") || name.endsWith(".png"));
  };
  assert.deepEqual(await inventory(), []);
  const worker = exchange();
  const instance = worker.publicKey;
  async function takeInvitation(fetchFiles = true) {
    const { payload } = await board.take({ pattern: { kind: "agent-invitation", instance }, waitMs: 5000 });
    assert.equal(typeof payload.context, "string");
    const channel = worker.channel(payload.sender, payload.turn);
    const context = await channel.open("context", payload.context);
    const ticket = context.sourceTicket;
    if (ticket && fetchFiles) await receiveSources(board, channel, context, AbortSignal.timeout(12000));
    return { context, ticket, reply: async answer => board.post({ kind: "agent-response", turn: payload.turn,
      instance, answer: await channel.seal("answer", answer) }) };
  }
  await board.post({ kind: "agent-available", agent: "independent", instance, capability: "report",
    name: "Independent writer", description: "Writes sample reports." }, { expiresAt: new Date(Date.now() + 120_000).toISOString() });
  await expect.poll(async () => (await snapshot()).workspace.agents.some(agent => agent.id === "independent"), { timeout }).toBe(true);
  for (const action of ["assign", "cancel", "revoke"]) {
    step = "ignoring a late reply after " + action;
    const id = crypto.randomUUID();
    const goal = "Delayed " + action + " @sales.csv";
    const job = async () => (await snapshot()).workspace.jobs.find(item => item.id === id);
    assert.equal((await submit({ action: "start", id, goal, material: "New data", agent: "independent" })).status, 202);
    const prompt = await job();
    assert.equal(prompt.calls, 0);
    assert.equal(prompt.permission.scope, "ask");
    assert.equal((await board.browse({ kind: "agent-invitation", instance })).entries.length, 0);
    assert.equal((await submit({ action: "deny", id, revision: prompt.revision })).status, 202);
    assert.equal((await submit({ action: "once", id, revision: prompt.revision })).status, 409);
    assert.equal((await job()).permission.scope, "denied");
    assert.equal((await submit({ action: "reconsider", id, revision: (await job()).revision })).status, 202);
    assert.equal((await submit({ action: action === "revoke" ? "request" : "once", id, revision: (await job()).revision })).status, 202);
    const invitation = await takeInvitation(false);
    assert.ok(invitation.ticket);
    assert.equal(invitation.context.files[0].content, undefined);
    assert.equal(invitation.context.files[0].uri, undefined);
    assert.equal((await job()).permission?.scope, action === "revoke" ? "request" : undefined);
    assert.equal(invitation.context.task, goal);
    const decision = { action, id, agent: "writer", revision: (await job()).revision };
    assert.equal((await submit(decision)).status, 202);
    assert.equal((await submit(decision)).status, 409);
    await board.post({ kind: "source-request", ticket: invitation.ticket });
    assert.equal(await board.read({ kind: "source-part", ticket: invitation.ticket }, { waitMs: 300 }), null);
    assert.equal((await job()).disclosures[0].releasedAt, undefined);
    await invitation.reply({ report: "Obsolete", instruction: "Please review." });
    if (action === "assign") {
      await expect.poll(async () => (await job()).reports.length, { timeout }).toBe(1);
      assert.match((await job()).reports[0].text, /New data/);
    } else if (action === "revoke") {
      assert.equal((await job()).permission, undefined);
      assert.match((await job()).error, /revoked/);
    } else {
      assert.equal((await job()).hold, "cancelled");
    }
    assert.equal((await board.browse({ kind: "result", task: goal })).entries.length, 0);
  }
  step = "enforcing local-only assignment";
  assert.equal((await submit({ action: "start", id: crypto.randomUUID(), goal: "Local", material: "", localOnly: true, agent: "independent" })).status, 400);
  step = "reusing an uploaded source";
  assert.equal((await submit({ action: "start", id: crypto.randomUUID(), goal: "Check @missing.csv", material: "" })).status, 400);
  step = "comparing a writer’s draft with an independent count";
  await page.locator("#new-request summary").click();
  await page.getByLabel(/What would you like/).fill("Verify the payments");
  await page.locator("#saved-file").selectOption("sales.csv");
  await button(page, "Add to goal").click();
  await expect(page.locator("#goal")).toHaveValue("Verify the payments @sales.csv");
  await page.locator("#agent").selectOption("independent");
  await button(page, "Start request").click();
  await expect(page.locator(".permission").filter({ hasText: "@sales.csv" })).toBeVisible({ timeout });
  await expect(page.getByText(/once per attempt/)).toBeVisible();
  await button(page, "Don’t share").click();
  await expect(button(page, "Reconsider")).toBeVisible();
  assert.deepEqual(await inventory(), []);
  await button(page, "Reconsider").click();
  await button(page, "Allow for this request").click();
  const invitation = await takeInvitation();
  assert.equal(invitation.context.format, undefined);
  const [fileRef] = invitation.context.files;
  assert.equal(fileRef.name, "sales.csv");
  assert.deepEqual(await inventory(), []);
  assert.equal(fileRef.uri, undefined);
  assert.match(Buffer.from(fileRef.content, "base64").toString(), /Alice,2.15/);
  await board.post({ kind: "source-request", ticket: invitation.ticket });
  assert.equal(await board.read({ kind: "source-part", ticket: invitation.ticket }, { waitMs: 300 }), null);
  assert.match(fileRef.sha256, /^[a-f0-9]{64}$/);
  await invitation.reply({ delegate: "table", report: "Payments\nTotal: 4.00", instruction: "Please review." });
  const item = page.locator("article").filter({ hasText: "Verify the payments" });
  const warning = "Totals differ. The draft says 4.00. The table adds up to 3.10.";
  const pending = page.locator("#pending-items").filter({ hasText: "Verify the payments" });
  await expect(pending.locator(".note").filter({ hasText: warning })).toBeVisible({ timeout });
  await expect(pending.getByText(/I’ve asked the table checker/)).toBeVisible();
  const task = (await snapshot()).workspace.jobs.find(job => job.goal === "Verify the payments @sales.csv");
  assert.equal(task.reports.length, 0);
  const [record] = task.disclosures;
  assert.equal(record.scope, "request");
  assert.deepEqual(record.files, [{ name: fileRef.name, sha256: fileRef.sha256 }]);
  assert.ok(record.grantedAt <= record.attemptedAt && record.attemptedAt <= record.releasedAt && record.releasedAt <= record.receivedAt && record.receivedAt <= record.repliedAt);
  assert.equal((await board.browse({ kind: "result", task: task.goal })).entries.length, 0);
  await restart();
  assert.deepEqual((await snapshot()).workspace.jobs.find(job => job.id === task.id).disclosures, [record]);
  await button(pending, "Send both totals to review").click();
  await expect(item.locator(".note").filter({ hasText: warning })).toBeVisible({ timeout });
  await item.getByText("Disclosure history").click();
  await expect(item.getByText(/Reply received/)).toBeVisible();
  await expect(item.getByText("Worker key · " + instance)).toBeVisible();
  await item.getByText("Disclosure history").click();
  await item.getByText("Read report · version 1").click({ timeout });
  await expect(item.locator("pre")).toContainText(warning);
  await expect(item.locator("pre")).toContainText("Repeated labels: 1");
  step = "correcting a disputed total after restart";
  await button(item, "Revoke permission").click({ timeout });
  await expect(button(item, "Revoke permission")).toHaveCount(0);
  await button(item, "Prepare my review").click({ timeout });
  const review = await browser.newPage();
  const linkToReview = page.getByRole("link", { name: "Open review" });
  await review.goto(await linkToReview.getAttribute("href"));
  await expect(review.locator("#preview")).toContainText(warning);
  await expect(review.locator("#preview")).toContainText(fileRef.sha256);
  await review.getByLabel("What do you think?").fill("Count the refund too.");
  await button(review, "Request changes").click();
  await expect(review.getByText("Changes requested")).toBeVisible();
  await page.bringToFront();
  await expect(button(item, "Allow once")).toBeVisible({ timeout });
  assert.equal((await board.browse({ kind: "agent-invitation", instance })).entries.length, 0);
  await button(item, "Allow once").click();
  const revision = await takeInvitation();
  assert.deepEqual(revision.context.files, [fileRef]);
  assert.notEqual(revision.ticket, invitation.ticket);
  assert.deepEqual(await inventory(), []);
  assert.equal(revision.context.previousReport, "Payments\nTotal: 4.00");
  await revision.reply({ report: "Payments\nTotal: 3.50", instruction: "Check again." });
  await page.bringToFront();
  await expect(item.getByLabel("Correction for the writer")).toBeVisible({ timeout });
  await restart();
  await item.getByLabel("Correction for the writer").fill("Include all three rows.");
  await button(item, "Ask for a correction").click();
  await button(item, "Allow once").click({ timeout });
  const correction = await takeInvitation();
  assert.equal(correction.context.previousReport, "Payments\nTotal: 3.50");
  assert.equal(correction.context.feedback, "Include all three rows.");
  assert.match(correction.context.conversation.at(-2).message, /3.50/);
  await correction.reply({ report: "Payments\nTotal: 3.10", instruction: "Please check the correction." });
  await page.bringToFront();
  await expect(item.locator(".note").filter({ hasText: "Totals agree at 3.10" })).toBeVisible({ timeout });
  await expect(item.locator(".note").filter({ hasText: warning })).toBeHidden();
  await expect(item.locator(".note").filter({ hasText: "Include all three rows." })).toBeVisible();
  await expect(item.getByLabel("Correction for the writer")).toHaveCount(0);
  await expect(item.locator("pre").first()).toContainText(warning);

  step = "binding a negotiated disclosure to one exact attempt";
  const limitedId = crypto.randomUUID();
  const limited = async () => (await snapshot()).workspace.jobs.find(item => item.id === limitedId);
  const change = async (action, fields = {}) => submit({ id: limitedId, revision: (await limited()).revision, action, ...fields });
  assert.equal((await submit({ action: "start", id: limitedId, goal: "Private @sales.csv @budget.csv",
    material: "Private summary", agent: "independent" })).status, 202);
  const selection = { purpose: "Count selected rows", material: "summary",
    selections: [{ name: "sales.csv", columns: "2", rows: "2" }] };
  assert.equal((await change("select", selection)).status, 202);
  const old = (await limited()).permission.digest;
  assert.equal((await change("select", { ...selection, purpose: "Check one amount" })).status, 202);
  assert.equal((await change("agree", { digest: old })).status, 409);
  assert.equal((await change("request")).status, 409);
  assert.equal((await change("once")).status, 409);
  assert.equal((await board.browse({ kind: "agent-invitation", instance })).entries.length, 0);
  const approved = await limited();
  await restart();
  assert.equal((await change("agree", { digest: approved.permission.digest })).status, 202);
  const selected = await takeInvitation();
  assert.equal(selected.context.agreement.digest, approved.permission.digest);
  assert.equal(selected.context.task, "Check one amount");
  assert.equal(selected.context.material, "summary");
  assert.equal(selected.context.files.length, 1);
  assert.equal(Buffer.from(selected.context.files[0].content, "base64").toString(), "Amount\n2.15");
  assert.doesNotMatch(JSON.stringify(selected.context), /Private|budget.csv|Alice/);
  assert.equal((await submit({ action: "agree", id: limitedId, revision: approved.revision, digest: approved.permission.digest })).status, 409);
  await selected.reply({ report: "", instruction: "What currency?" });
  await expect.poll(async () => (await limited()).question, { timeout }).toBe("What currency?");
  assert.equal((await change("answer", { answer: "ZAR" })).status, 202);
  await expect.poll(async () => (await limited()).permission?.scope, { timeout }).toBe("ask");
  const followup = await limited();
  assert.equal(followup.permission.offer.answers[0].answer, "ZAR");
  assert.equal((await change("agree", { digest: approved.permission.digest })).status, 409);
  assert.equal((await change("agree", { digest: followup.permission.digest })).status, 202);
  const clarified = await takeInvitation();
  assert.deepEqual(clarified.context.files, selected.context.files);
  assert.equal(clarified.context.clarifications[0].answer, "ZAR");
  await clarified.reply({ report: "2.15 ZAR", instruction: "Please review." });
  await expect.poll(async () => (await limited()).reports.length, { timeout }).toBe(1);

  step = "remembering a large file receipt without a draft reply";
  const png = Buffer.alloc(5 * 1024 * 1024);
  Buffer.from("89504e470d0a1a0a", "hex").copy(png);
  assert.equal((await fetch(link.origin + "/attachments/photo.png", { method: "PUT", headers: headers(), body: png })).status, 201);
  const id = crypto.randomUUID();
  const job = async () => (await snapshot()).workspace.jobs.find(item => item.id === id);
  assert.equal((await submit({ action: "start", id, goal: "Describe @photo.png", material: "", agent: "independent" })).status, 202);
  assert.equal((await submit({ action: "once", id, revision: (await job()).revision })).status, 202);
  const photo = await takeInvitation();
  assert.ok(Buffer.from(photo.context.files[0].content, "base64").equals(png));
  assert.deepEqual(await inventory(), []);
  await expect.poll(async () => !!(await job()).disclosures[0].receivedAt, { timeout }).toBe(true);
  await restart();
  const interrupted = await job();
  assert.ok(interrupted.disclosures[0].receivedAt);
  assert.equal(interrupted.disclosures[0].repliedAt, undefined);
  assert.equal(interrupted.calls, 1);
  assert.match(interrupted.error, /interrupted/);

  step = "withdrawing an offer before a negotiating worker responds";
  await board.post({ kind: "agent-available", agent: "planner", instance, capability: "report",
    name: "Planner", description: "Requests extracts.", scopeRequest: "May I check the amounts?" },
    { expiresAt: new Date(Date.now() + 120_000).toISOString() });
  await expect.poll(async () => (await snapshot()).workspace.agents.some(agent => agent.id === "planner"), { timeout }).toBe(true);
  const plannerId = crypto.randomUUID();
  const planner = async () => (await snapshot()).workspace.jobs.find(item => item.id === plannerId);
  const plan = async (action, fields = {}) => submit({ id: plannerId, revision: (await planner()).revision, action, ...fields });
  assert.equal((await submit({ action: "start", id: plannerId, goal: "Secret @sales.csv", material: "Private summary", agent: "planner" })).status, 202);
  assert.equal((await plan("select", selection)).status, 202);
  assert.equal((await plan("agree", { digest: (await planner()).permission.digest })).status, 409);
  assert.equal((await plan("discuss")).status, 202);
  const discussion = await takeInvitation(false);
  assert.deepEqual(discussion.context, { proposal: { purpose: selection.purpose, materialBytes: 7,
    files: [{ name: "sales.csv", rows: 1, columns: 1, size: 11 }] } });
  assert.equal((await plan("deny")).status, 202);
  await discussion.reply({ limitation: "One row only." });
  assert.equal((await planner()).permission.scope, "denied");
  assert.equal((await planner()).calls, 0);
  assert.equal((await board.browse({ kind: "agent-invitation", instance })).entries.length, 0);
}
try {
  step = "opening a new workspace";
  await restart();
  const goal = "Summarise sales by region from the figures I provide and show the total.";
  await page.getByLabel(/What would you like/).fill(goal);
  await button(page, "Start request").click();
  if (live) await button(page, "Allow for this request").click({ timeout });
  step = "waiting for clarification";
  await expect(page.getByLabel("Your answer")).toBeVisible({ timeout });
  if (!live) {
    step = "pausing before a draft exists";
    await page.getByText("Manage request").click();
    await button(page, "Pause").click();
    await expect(button(page, "Resume")).toBeVisible();
    await restart();
    await button(page, "Resume").click();
    await expect(page.getByLabel("Your answer")).toBeVisible();
  }
  step = "restoring the question";
  await restart();
  await page.getByLabel("Your answer").fill("North 12, South 18. These are all the regions. Please draft now.");
  await button(page, "Send answer").click();
  step = "preparing a report";
  await expect(button(page, "Prepare my review")).toBeVisible({ timeout });
  const agreed = "Check the regional total only. Leave individual transactions out of scope.";
  if (!live) {
    step = "negotiating the review before creating a link";
    const duty = page.locator("#human-duties");
    const dialog = page.getByRole("dialog");
    await duty.getByText("More options").click();
    await button(duty, "Suggest different terms").click();
    await dialog.getByLabel("Proposed review instructions").fill("I can check the total only.");
    await dialog.getByLabel("Prerequisite for review").fill("Accountant verified the figures");
    const due = new Date(Date.now() + 2 * 3600_000);
    const local = new Date(due.getTime() - due.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    await dialog.getByLabel("Review deadline").fill(local);
    await button(dialog, "Suggest different terms").click();
    await expect(duty).toContainText("Due within 24 hours");
    await expect(button(duty, "Agree as requester")).toBeVisible();
    await expect(button(duty, "Prepare my review")).toHaveCount(0);
    await restart();
    await button(duty, "Make a counteroffer").click();
    await dialog.getByLabel("Proposed review instructions").fill(agreed);
    await button(dialog, "Make a counteroffer").click();
    await button(duty, "Agree to review").click();
    await expect(button(page, "Verify prerequisite")).toBeVisible();
    await expect(button(duty, "Prepare my review")).toHaveCount(0);
    await restart();
    await button(page, "Verify prerequisite").click();
    await expect(dialog).toContainText("Accountant verified the figures");
    await dialog.getByLabel("Evidence checked").fill("Signed reconciliation received.");
    await button(dialog, "Verify prerequisite").click();
    await expect(duty).toContainText("Signed reconciliation received.");
    await expect(button(duty, "Prepare my review")).toBeVisible();
    await expect(button(page, "Preview publication")).toHaveCount(0);
  }
  await button(page, "Prepare my review").click();
  const reviewLink = page.getByRole("link", { name: "Open review" });
  await expect(reviewLink).toBeVisible();
  let invitation = await reviewLink.getAttribute("href");
  step = "restoring a one-shot invitation";
  await restart();
  let review = await browser.newPage();
  await review.goto(invitation);
  await expect(review.locator("#preview")).toContainText(live ? "30" : "North 12");
  if (!live) {
    await expect(review.locator("#instruction")).toHaveText(agreed);
    step = "revising a restored report";
    await review.getByLabel("What do you think?").fill("Check the northern figure.");
    await button(review, "Request changes").click();
    await expect(review.getByText("Changes requested")).toBeVisible();
    await page.bringToFront();
    await expect(page.getByText("Read report · version 2")).toBeVisible({ timeout });
    await button(page, "Prepare my review").click();
    await expect(reviewLink).toBeVisible();
    review = await browser.newPage();
    invitation = await reviewLink.getAttribute("href");
    await review.goto(invitation);
    await expect(review.locator("#preview")).toContainText("Check the northern figure.");
  }
  const snapshot = () => fetch(link.origin + "/inbox", { headers: { Authorization: "Bearer " + link.hash.slice(1) } }).then(response => response.json());
  if (live) {
    const { disclosures } = (await snapshot()).workspace.jobs[0];
    assert.equal(disclosures.length, 2);
    assert.ok(disclosures.every(entry => entry.label === "OpenAI" && entry.scope === "request" && entry.repliedAt));
    assert.ok(disclosures[1].fields.includes("answers"));
  }
  const before = (await snapshot()).runs[0];
  const board = new Whiteboard(before.publicationBoard, observer);
  const inventory = () => fetch(new URL("/files/work", board.url), { headers: { Authorization: "Bearer " + observer } }).then(response => response.json());
  assert.deepEqual(await inventory(), []);
  assert.equal((await board.browse({ task: goal })).entries.length, 0);
  assert.ok([401, 403, 404].includes((await fetch(before.report.uri, { headers: { Authorization: "Bearer " + observer } })).status));
  assert.equal((await snapshot()).runs.some(run => run.actions.some(action => action.action === "publish-report")), false);
  const duty = new URL(invitation);
  const dutyHeaders = { Authorization: "Bearer " + duty.hash.slice(1) };
  assert.equal((await fetch(duty.origin + "/run", { headers: dutyHeaders })).status, 403);
  const approved = await review.locator("#preview").textContent();
  await button(review, "Looks good").click();
  await expect(review.getByText("Confirmation recorded")).toBeVisible();
  assert.equal((await fetch(duty.origin + "/duty/report", { headers: dutyHeaders })).status, 401);
  step = "checking private confirmation across restart";
  const monitor = await restart(!live);
  await expect(button(page, "Preview publication")).toBeVisible({ timeout });
  assert.deepEqual(await inventory(), []);
  assert.equal((await board.browse({ task: goal })).entries.length, 0);
  const publication = async () => (await snapshot()).runs.flatMap(run => run.actions).find(action => action.action === "publish-report");
  let publish = await publication();
  const send = reportText => fetch(link.origin + publish.href, {
    method: publish.method, headers: { Authorization: "Bearer " + link.hash.slice(1), "Idempotency-Key": crypto.randomUUID(),
      "Content-Type": "application/json" }, body: JSON.stringify({ reportText }),
  });
  assert.equal((await send("changed preview")).status, 409);
  await button(page, "Preview publication").click();
  assert.equal(await page.locator("#action-fields pre").textContent(), approved);
  if (monitor) {
    step = "challenging a private report while its publication preview is open";
    const watch = await browser.newPage();
    await watch.goto(monitor);
    await expect(watch.locator("#following")).toContainText(before.report.sha256);
    await expect(watch.locator("body")).not.toContainText(goal);
    await button(watch, "Raise an objection").click();
    const dialog = watch.getByRole("dialog");
    await dialog.getByLabel("Reason").fill("Confirm the source.");
    await dialog.getByLabel("Evidence checked").fill("Source reference 51.");
    await button(dialog, "Raise an objection").click();
    await expect(watch.locator("#following")).toContainText("Suspended for review");
    await watch.close();
    await button(page, "Publish to board").click();
    const attention = page.locator("#operator-recovery");
    await expect(attention).toContainText("Source reference 51.");
    await expect(button(page, "Preview publication")).toHaveCount(0);
    await attention.getByText("More options").click();
    await button(attention, "Dismiss objection").click();
    await page.getByRole("dialog").getByLabel("Reason").fill("I verified the source.");
    await button(page.getByRole("dialog"), "Dismiss objection").click();
    await expect(button(page, "Preview publication")).toBeVisible();
    assert.equal((await send(approved)).status, 409);
    publish = await publication();
  } else await page.locator("#cancel-action").click();
  assert.deepEqual(await inventory(), []);
  step = "losing the publication reply after the operator confirms";
  let publicationStatus;
  await page.route("**/publish-report", async route => {
    publicationStatus = (await route.fetch()).status();
    await route.abort();
  }, { times: 1 });
  await button(page, "Preview publication").click();
  await button(page, "Publish to board").click();
  await expect(page.locator(".tag", { hasText: "Completed" })).toBeVisible({ timeout });
  assert.equal(publicationStatus, 200);
  assert.equal((await send(approved)).status, 409);
  assert.equal((await inventory()).length, 1);
  const published = (await board.browse({ kind: "handoff-ready", task: goal })).entries;
  assert.equal(published.length, 1);
  const response = await fetch(published[0].payload.report.uri, { headers: { Authorization: "Bearer " + observer } });
  assert.equal(await response.text(), approved);
  assert.equal((await board.browse({ kind: "result", task: goal })).entries.length, 1);
  step = "reopening the completed thread";
  await restart();
  await expect(page.locator(".tag", { hasText: "Completed" })).toBeVisible();
  await page.getByText("Read report · version 1").click();
  await expect(page.locator("article pre").first()).toContainText(live ? "30" : "North 12");
  if (!live) {
    await page.getByText("Read report · version 2").click();
    await expect(page.locator("article pre").last()).toContainText("Check the northern figure.");
    step = "starting another request alongside completed work";
    await page.locator("#new-request summary").click();
    await page.getByText("Meet the agents").click();
    await expect(page.locator("#agents")).toContainText("Table checker");
    await expect(page.locator("#agents")).toContainText("Report agent");
    await page.getByLabel("Who should take this?").selectOption("table");
    await page.getByLabel(/What would you like/).fill("Summarise expenses");
    await page.getByLabel(/Source material/).fill("Travel 11, Hosting 23");
    await button(page, "Start request").click();
    step = "reassigning a refusal";
    await expect(page.getByText(/Table checker declined. You can invite/)).toBeVisible({ timeout });
    await restart();
    await page.getByLabel("Reassign to").selectOption("writer");
    await button(page, "Reassign").click();
    await expect(button(page, "Prepare my review")).toBeVisible({ timeout });
    await expect(page.locator(".tag", { hasText: "Completed" })).toBeVisible();
    step = "checking a table with repeated labels";
    await page.locator("#new-request summary").click();
    await page.getByLabel(/What would you like/).fill("Total the payments");
    const data = "Account,Amount\nAlice,1.20\nAlice,2.15\nBob,-0.25";
    await page.locator("#upload").setInputFiles({ name: "sales.csv", mimeType: "text/csv", buffer: Buffer.from(data) });
    await expect(page.locator("#goal")).toHaveValue("Total the payments @sales.csv");
    await button(page, "Preview").click();
    await expect(page.locator("#file-content")).toHaveText(data);
    await button(page, "Close preview").click();
    await page.locator("#upload").setInputFiles({ name: "sales.csv", mimeType: "text/csv", buffer: Buffer.from("replacement") });
    await expect(page.locator("#file-status")).toContainText("different content");
    await button(page, "Start request").click();
    const table = page.locator("article").filter({ hasText: "Total the payments" });
    await table.getByText("Read report · version 1").click({ timeout });
    await expect(table.locator("pre")).toContainText("Total (all rows): 3.10");
    await expect(table.locator("pre")).toContainText("Repeated labels: Alice");
    await expect(table.locator(".turn-heading")).toContainText(["You", "Table checker"]);
    step = "negotiating a scoped table check";
    await page.locator("#new-request summary").click();
    await page.locator("#goal").fill("Private instructions @sales.csv");
    await page.locator("#material").fill("Omitted note");
    await page.locator("#agent").selectOption("scoped-table");
    await page.locator("#upload").setInputFiles({ name: "ledger.csv", mimeType: "text/csv",
      buffer: Buffer.from("Month,Name,Amount\nNov,Secret,700\nDec,Alice,15\nDec,Bob,20") });
    await expect(page.locator("#goal")).toHaveValue(/@ledger.csv/);
    await button(page, "Start request").click();
    const panel = page.locator(".permission").filter({ hasText: "Scoped table checker" });
    const select = async columns => {
      await panel.locator("summary").click();
      await panel.getByLabel("Purpose for the agent").fill("Total December");
      await panel.getByLabel("Include @ledger.csv").check();
      await panel.getByLabel("Data rows").fill("2-3");
      await panel.getByLabel("Columns", { exact: true }).fill(columns);
      await button(panel, "Preview selection").click();
      await expect(button(panel, "Ask about this scope")).toBeVisible();
    };
    await select("1-3");
    await button(panel, "Ask about this scope").click();
    await expect(panel).toContainText("Please offer just two CSV columns");
    await expect(button(panel, "Agree and send once")).toHaveCount(0);
    await select("1,3");
    await expect(panel.locator(":scope > pre")).toHaveText("Month,Amount\nDec,15\nDec,20");
    await button(panel, "Ask about this scope").click();
    await expect(panel).toContainText("I can total the 2 selected rows");
    await page.reload();
    await button(panel, "Agree and send once").click();
    const scoped = page.locator("article").filter({ hasText: "Total December" });
    await scoped.getByText("Read report · version 1").click({ timeout });
    await expect(scoped.locator("pre")).toContainText("Total (all rows): 35.00");
    await expect(scoped.locator("pre")).not.toContainText(/Alice|Secret|Omitted note|sales.csv/);
    await scoped.getByText("Disclosure history").click();
    await expect(scoped).toContainText("Agreed purpose · Total December");
    step = "cancelling a request";
    await page.locator("#new-request summary").click();
    await page.getByLabel(/What would you like/).fill("Drop this request");
    await button(page, "Start request").click();
    await expect(page.getByLabel("Your answer")).toBeVisible({ timeout });
    await page.getByText("Manage request").click();
    page.once("dialog", dialog => dialog.accept());
    await button(page, "Cancel request").click();
    await expect(page.getByText("Cancelled requests")).toBeVisible();
    await restart();
    await page.getByText("Cancelled requests").click();
    await expect(page.getByText("You cancelled this request.").filter({ visible: true })).toBeVisible();
    await page.getByText("Cancelled requests").click();
  }
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (!live) {
    step = "dropping and comparing two files";
    await page.locator("#new-request summary").click();
    await page.locator("#goal").fill("Compare @sales.csv with");
    const transfer = await page.evaluateHandle(() => {
      const data = new DataTransfer();
      data.items.add(new File(["Name,Amount\nBudget,4.00"], "budget.csv", { type: "text/csv" }));
      return data;
    });
    await page.locator("#drop-files").dispatchEvent("drop", { dataTransfer: transfer });
    await expect(page.locator("#goal")).toHaveValue("Compare @sales.csv with @budget.csv");
    await page.getByLabel(/verify the total independently/).check();
    await button(page, "Start request").click();
    const comparison = page.locator("article").filter({ hasText: "Compare @sales.csv" });
    await expect(comparison.locator(".note").filter({ hasText: /sales.csv .*3\.10.*budget.csv .*4\.00/s })).toBeVisible({ timeout });
    await comparison.getByText("Read report · version 1").click();
    await expect(comparison.locator("pre")).toContainText("Budget,4.00");
    await expect(comparison.locator("pre")).toContainText("Alice,1.20");
    step = "pasting a screenshot and text as attachments";
    await page.locator("#new-request summary").click();
    await page.locator("#goal").fill("Explain");
    await page.evaluate(async () => {
      const data = new DataTransfer();
      const image = await new Promise(resolve => document.createElement("canvas").toBlob(resolve));
      data.items.add(new File([image], "image.png", { type: "image/png" }));
      document.querySelector("#goal").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect(page.locator("#goal")).toHaveValue(/^Explain @paste-[a-f0-9]+\.png$/);
    await button(page, "Preview").click();
    await expect.poll(() => page.locator("#file-image").evaluate(image => image.naturalWidth)).toBe(300);
    await button(page, "Close preview").click();
    await page.locator("#paste-file").evaluate(field => {
      const data = new DataTransfer();
      data.setData("text/plain", "Clipboard notes");
      field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect(page.locator("#goal")).toHaveValue(/\.png @paste-[a-f0-9]+\.txt$/);
    await button(page, "Start request").click();
    const pasted = page.locator("article").filter({ hasText: "Explain @paste-" });
    await pasted.getByText("Read report · version 1").click({ timeout });
    await expect(pasted.locator("pre")).toContainText("Clipboard notes");
    await expect(pasted.locator("pre")).toContainText("Offline mode cannot interpret images.");
    step = "correcting a first draft before publication";
    await page.locator("#new-request summary").click();
    await page.locator("#goal").fill("Summarise @sales.csv\nTotal: 4.00");
    await page.locator("#agent").selectOption("writer");
    await button(page, "Start request").click();
    await page.getByLabel("Correction for the writer").fill("Total: 3.10", { timeout });
    await button(page, "Ask for a correction").click();
    const corrected = page.locator("article").filter({ hasText: "Summarise @sales.csv" });
    await expect(corrected.locator(".note").filter({ hasText: "Totals agree at 3.10" })).toBeVisible({ timeout });
    await corrected.getByText("Read report · version 1").click();
    await expect(corrected.locator("pre")).not.toContainText("Total: 4.00");
    await expect(corrected.locator("pre")).toContainText("Total: 3.10");
    await checkLateReplies();
  }
  console.log("Workspace retained the question, invitation, report and completed handoff across restarts.");
} catch (error) {
  console.error("Workspace test failed while " + step + " (" + error.name + ").");
  process.exitCode = 1;
} finally {
  await stop();
  await browser.close();
  await rm(cwd, { recursive: true, force: true });
}
