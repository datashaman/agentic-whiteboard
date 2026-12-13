import { testInbox, withInbox } from "./inbox.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { Whiteboard } from "../shared/whiteboard.mjs";
import { requesterClient } from "../examples/linda-requester.mjs";
import { writeReport } from "../examples/linda-report-worker.mjs";
import { verifiedReport } from "../examples/linda-report.mjs";

const hash = data => createHash("sha256").update(data).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const example = name => fileURLToPath(new URL("../examples/" + name + ".mjs", import.meta.url));

export async function testHumanDuty({ cli, origin, scratch, env, artifacts }) {
  const boardURL = origin + "/api/boards/handoff";
  cli("board", "create", "handoff", "Human handoff");
  const issue = name => JSON.parse(cli("access", "issue", "handoff", name, "read,post")).token;
  const agentToken = issue("Report agent");
  const boardToken = issue("File coordinator");
  const board = new Whiteboard(boardURL, agentToken);
  const reportURL = origin + "/files/handoff/report.txt";
  const reportText = "Quarterly report verified against the draft.\n";
  const upload = await fetch(reportURL, {
    method: "PUT", body: reportText, headers: { Authorization: "Bearer " + agentToken },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(upload.status, 201);
  const report = await board.post({
    kind: "result", task: "quarterly-report", title: "Quarterly report", report: { uri: reportURL },
  });
  const task = await board.post({ kind: "regional-report", task: "quarterly-report", north: 12, south: 18 });
  const requester = secret();
  const approver = secret();
  const operator = secret();
  const statePath = join(scratch, "human-duty.db");
  const coordinatorEnv = {
    ...env, BOARD_URL: boardURL, BOARD_TOKEN: boardToken, LINDA_OPERATOR_TOKEN: operator,
    LINDA_APPROVER_TOKEN: approver, LINDA_REQUESTER_TOKEN: requester,
  };
  cli("schemas", "strict", "handoff", "on");
  assert.throws(() => execFileSync(process.execPath,
    [example("linda-file-acceptance"), statePath, report.id, "0"],
    { cwd: scratch, env: coordinatorEnv, encoding: "utf8", stdio: "pipe", timeout: 5_000 }),
  error => error.status === 1 && error.stderr.includes("board/workflow-event@1"));
  for (const name of ["artifact-acceptance", "handoff-ready", "workflow-event", "uppercase-file-result"]) {
    cli("schemas", "register", "handoff", fileURLToPath(new URL("../examples/schemas/" + name + ".json", import.meta.url)));
  }
  const typedResult = { ...report.payload, schema: "board/uppercase-file-result@1", sourceEntryId: report.id };

  let address;
  async function withCoordinator(port, work, sourceId = report.id, file = statePath, nodeArgs = []) {
    const child = spawn(process.execPath, [...nodeArgs, example("linda-file-acceptance"), file, sourceId, port], {
      cwd: scratch, env: coordinatorEnv, stdio: ["ignore", "pipe", "inherit"],
    });
    const lines = createInterface({ input: child.stdout });
    try {
      const [line] = await once(lines, "line", { signal: AbortSignal.timeout(5_000) });
      address = new URL(line.match(/http:\/\/[^ ]+/)[0]);
      return await work();
    } finally {
      lines.close();
      if (child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, "exit");
        child.kill();
        await stopped;
      }
    }
  }

  async function call(path, token, status, { method = "GET", body, key = randomUUID() } = {}) {
    const response = await fetch(new URL(path, address), {
      method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(5_000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Idempotency-Key": key },
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  const runAgent = (...args) => execFileSync(process.execPath, [example("linda-report-agent"), ...args], {
    cwd: scratch, encoding: "utf8", timeout: 15_000, stdio: "pipe",
    env: { ...env, LINDA_ACTION_URL: address.origin, LINDA_REQUESTER_TOKEN: requester },
  });
  const agentRejects = (message, ...args) => assert.throws(() => runAgent(...args),
    error => error.status === 1 && error.stdout === "" && message.test(error.stderr));
  const offer = (state, name) => state.actions.find(action => action.action === name);
  const get = token => call("/run", token, 200);
  const act = (action, token, body, status = 200, key) => call(action.href, token, status, { method: action.method, body, key });

  const instruction = "Check that the report matches the quarterly draft.";
  const invite = async () => act(offer(await get(approver), "delegate"), approver, { instruction }, 201);
  const acceptKey = randomUUID();
  const dutyAcceptance = await withCoordinator("0", async () => {
    const before = await call("/run", requester, 200);
    assert.deepEqual(before.actions.map(action => action.action), ["request-review"]);
    assert.equal(offer(await get(approver), "accept-duty"), undefined);
    agentRejects(/does not offer replace-report/, "replace", report.id);
    assert.match(runAgent("request", instruction), /Waiting for a person/);
    assert.match(runAgent("request", instruction), /Waiting for a person/);
    assert.match(runAgent("resume"), /Waiting for a person/);
    const review = await call("/run", approver, 200);
    assert.equal(review.reviewRequest, instruction);
    assert.equal(review.dutyDisposition, "pending");
    const accept = offer(review, "accept-duty");
    const decline = offer(review, "decline-duty");
    await act(accept, requester, {}, 403);
    await act(accept, operator, {}, 403);
    const accepted = await act(accept, approver, {}, 200, acceptKey);
    assert.equal(accepted.dutyDisposition, "accepted");
    assert.equal(accepted.status, "awaiting-confirmation");
    assert.equal(accepted.acceptanceEntryId, null);
    assert.equal(offer(await get(requester), "continue"), undefined);
    assert.equal((await board.browse({ kind: "acceptance", sourceEntryId: report.id })).entries.length, 0);
    await act(decline, approver, { reason: "Stale" }, 409);
    return { accept, receipt: accepted.receipt };
  });
  const invitation = await withCoordinator(address.port, async () => {
    const review = await get(approver);
    assert.equal(review.dutyDisposition, "accepted");
    assert.deepEqual((await act(dutyAcceptance.accept, approver, {}, 200, acceptKey)).receipt, dutyAcceptance.receipt);
    await act(dutyAcceptance.accept, approver, {}, 409);
    const [confirm, delegate] = [offer(review, "confirm"), offer(review, "delegate")];
    await call(confirm.href, requester, 403, { method: "POST" });
    await call(delegate.href, requester, 403, { method: "POST", body: { instruction } });
    return call(delegate.href, approver, 201, { method: "POST", body: { instruction } });
  });

  await withCoordinator(address.port, async () => {
    const delegated = await get(approver);
    assert.equal(delegated.dutyDisposition, "delegated");
    assert.deepEqual(delegated.activeDelegation, { expiresAt: invitation.expiresAt });
    const external = await call("/duty", invitation.token, 200);
    assert.equal(external.thread, undefined);
    assert.deepEqual(delegated.thread.map(turn => turn.action), ["request-review", "accept-duty"]);
    assert.deepEqual(external.actions.map(action => action.action), ["confirm", "decline", "request-changes", "raise-concern"]);
    await act(offer(delegated, "escalate-duty"), invitation.token, { reason: "Out of scope" }, 403);
    await call("/duty/report", requester, 403);
    await call("/duty/report?path=secret.txt", invitation.token, 404);
    const browser = await chromium.launch();
    try {
      const openDuty = async link => {
        const page = await browser.newPage({ acceptDownloads: true });
        await page.goto(new URL(link.pageHref, address).href);
        return page;
      };
      const original = await openDuty(invitation);
      await expect(original.getByText(instruction)).toBeVisible();
      await expect(original.getByRole("button", { name: "I can’t help" })).toHaveCount(0);
      await original.getByText("More options").click();
      await original.getByLabel("What do you think?").fill("Private opt-out reason");
      await original.getByRole("button", { name: "I can’t help" }).click();
      await expect(original.getByRole("heading", { name: "Invitation declined" })).toBeVisible();
      assert.equal((await get(operator)).disposition, "declined");
      assert.equal((await get(operator)).dutyDisposition, "declined");
      assert.equal((await get(operator)).activeDelegation, null);
      const decline = (await board.history()).events.find(event => event.entry.payload.action === "decline");
      assert.equal(decline.entry.payload.schema, "board/workflow-event@1");
      assert.equal(decline.entry.payload.reason, undefined);

      const concerned = await openDuty(await invite());
      assert.equal((await get(operator)).disposition, null);
      assert.ok((await board.history()).events.some(event => event.entry.id === decline.entry.id));
      await concerned.getByText("More options").click();
      await concerned.getByRole("button", { name: "Raise a concern" }).click();
      await expect(concerned.getByRole("status")).toContainText("Add a reason");
      const concern = "The source totals need checking.";
      await concerned.getByLabel("What do you think?").fill(concern);
      const current = await get(requester);
      await Promise.all([
        concerned.getByRole("button", { name: "Raise a concern" }).click(),
        call("/run/" + current.roundId + "/continue", requester, 409, { method: "POST" }),
      ]);
      await expect(concerned.getByRole("heading", { name: "Run paused" })).toBeVisible();
      const held = await get(operator);
      assert.equal(held.holdReason, concern);
      assert.equal(held.handoff, "not-started");
      agentRejects(/run is paused/, "request", instruction);
      assert.match(runAgent("resume"), /Run paused/);
      await act(offer(held, "resume"), requester, { reason: "Unauthorized" }, 403);
      await act(offer(held, "resume"), operator, { reason: "The operator checked the source totals." });

      const olderApproval = offer(await get(approver), "confirm");
      const changes = await openDuty(await invite());
      await changes.getByLabel("What do you think?").fill("Update the closing paragraph.");
      await changes.getByRole("button", { name: "Request changes" }).click();
      await expect(changes.getByRole("heading", { name: "Changes requested" })).toBeVisible();
      assert.match(runAgent("resume"), /Update the closing paragraph/);
      const worker = {
        boardURL, boardToken: agentToken, taskId: task.id, signal: AbortSignal.timeout(10_000),
        requester: requesterClient(address.origin, requester),
      };
      const before = (await board.history()).events.filter(event => event.entry.payload.kind === "result").length;
      const heldDraft = await writeReport({ ...worker, generate: async context => {
        assert.equal(context.previousReport, reportText);
        assert.equal(context.feedback, "Update the closing paragraph.");
        assert.deepEqual(context.conversation, [
          { action: "request-review", message: instruction },
          { action: "request-changes", message: context.feedback },
        ]);
        await act(offer(await get(operator), "pause"), operator, { reason: "Wait for another reviewer." });
        return { report: "Superseded draft", instruction: "Please review." };
      } });
      assert.equal(heldDraft, undefined);
      assert.equal((await board.history()).events.filter(event => event.entry.payload.kind === "result").length, before);
      await act(offer(await get(operator), "resume"), operator, { reason: "Ready to proceed." });
      await assert.rejects(writeReport({ ...worker, generate: () => ({ report: reportText, instruction }) }), /new report/);
      agentRejects(/run is changes-requested/, "request", instruction);
      agentRejects(/Choose a newer result/, "replace", report.id);
      await act(olderApproval, approver, {}, 409);
      const copyURL = origin + "/files/handoff/copy.txt";
      assert.equal((await fetch(copyURL, {
        method: "PUT", body: reportText, headers: { Authorization: "Bearer " + agentToken },
      })).status, 201);
      const copy = await board.post({ ...typedResult, report: { uri: copyURL, sha256: "0".repeat(64) } });
      const replace = offer(await get(requester), "replace-report");
      assert.match((await act(replace, requester, { entryId: copy.id }, 400)).error, /identical/);
      assert.equal((await get(requester)).roundId, current.roundId);
      const replacementURL = origin + "/files/handoff/revised.txt";
      const replacementText = "Revised quarterly report with corrected totals.\n".repeat(1500);
      const uploaded = await fetch(replacementURL, {
        method: "PUT", body: replacementText, headers: { Authorization: "Bearer " + agentToken },
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(uploaded.status, 201);
      const replacement = await board.post({ ...typedResult, report: { uri: replacementURL } });
      assert.match(runAgent("replace", replacement.id), /waiting for review/);
      assert.match(runAgent("replace", replacement.id), /waiting for review/);
      assert.notEqual((await get(approver)).roundId, current.roundId);
      const revised = await get(approver);
      assert.equal(revised.dutyDisposition, "pending");
      assert.equal(revised.reviewRequest, instruction);
      assert.equal(revised.thread.filter(turn => turn.action === "replace-report").length, 1);
      assert(!JSON.stringify(revised.thread).includes("Private opt-out reason"));
      await act(olderApproval, approver, {}, 409);

      const finalInvite = await invite();
      const page = await openDuty(finalInvite);
      await expect(page.getByRole("heading", { name: "Could you take a look?" })).toBeVisible();
      await expect(page.getByText(instruction)).toBeVisible();
      await expect(page.locator("#preview")).toContainText("Preview unavailable");
      await expect(page).toHaveURL(new URL("/duty-page", address).href);
      assert.equal((await board.browse({ kind: "acceptance", sourceEntryId: report.id })).entries.length, 0);

      const download = page.waitForEvent("download");
      await page.getByRole("button", { name: "Download report" }).click();
      const file = await download;
      assert.equal(file.suggestedFilename(), "report.txt");
      assert.equal(await readFile(await file.path(), "utf8"), replacementText);
      await page.getByText("Review details").click();
      await expect(page.getByText("SHA-256 " + hash(replacementText))).toBeVisible();
      // Simulate a mutable store by changing the backing file between download and confirmation.
      const path = join(artifacts, hash("handoff"), "revised.txt");
      await writeFile(path, "different bytes");
      await call("/duty/report", finalInvite.token, 502);
      await page.getByRole("button", { name: "Looks good" }).click();
      await expect(page.getByRole("status")).toContainText("Report changed");
      await expect(page.getByRole("button", { name: "Request changes" })).toBeEnabled();
      await writeFile(path, replacementText);
      const reopened = await openDuty(finalInvite);
      await reopened.getByLabel("What do you think?").fill("The report matches.");
      await reopened.getByRole("button", { name: "Looks good" }).click();
      await expect(reopened.getByRole("heading", { name: "Confirmation recorded" })).toBeVisible();
      await expect(reopened.getByText(/^Receipt /)).toContainText(hash(replacementText));
      const repeat = await browser.newPage();
      await repeat.goto(new URL(finalInvite.pageHref, address).href);
      await expect(repeat.getByRole("status")).toContainText("already used");

      const [acceptance] = (await board.browse({ kind: "acceptance", sourceEntryId: replacement.id })).entries;
      assert.equal(acceptance.payload.schema, "board/artifact-acceptance@1");
      assert.equal(acceptance.payload.note, "The report matches.");
      assert.equal(acceptance.payload.report.uri, replacementURL);
      assert.equal(acceptance.payload.report.sha256, hash(replacementText));
      const offeredContinue = offer(await get(requester), "continue");
      assert.equal((await get(approver)).dutyDisposition, null);
      assert.equal((await get(approver)).activeDelegation, null);
      const paused = await act(offer(await get(operator), "pause"), operator, { reason: "Wait for the release window." });
      await act(offeredContinue, requester, {}, 409);
      agentRejects(/run is paused/, "replace", replacement.id);
      assert.match(runAgent("resume"), /Run paused/);
      assert.equal((await board.browse({ kind: "handoff-ready" })).entries.length, 0);
      const stale = offer(paused, "resume");
      await act(stale, operator, { reason: "First window opened." });
      const heldAgain = await act(offer(await get(operator), "pause"), operator, { reason: "Wait for the release window." });
      await act(stale, operator, { reason: "Previously cleared." }, 409);
      assert.equal((await get(operator)).holdReason, "Wait for the release window.");
      await act(offer(heldAgain, "resume"), operator, { reason: "The release window is open." });
      await writeFile(path, "changed after approval");
      await act(offer(await get(requester), "continue"), requester, {}, 202);
      assert.equal((await board.browse({ kind: "handoff-ready" })).entries.length, 0);
      await withInbox([{ url: address.origin, name: "Changed report", operator }], async (_, request) => {
        const { runs } = await (await request()).json();
        assert.equal(runs[0].recovery, "stalled");
        assert.ok(runs[0].actions.some(action => action.action === "retry"));
      });
      await writeFile(path, replacementText);
      await act(offer(await get(operator), "retry"), operator, {});
      assert.match(runAgent("resume"), /Report cleared for handoff/);
      assert.match(runAgent("resume"), /Report cleared for handoff/);
      const history = (await board.history()).events;
      const accepts = history.filter(event => event.operation === "post" && event.entry.payload.kind === "acceptance");
      const continued = history.filter(event => event.operation === "post" && event.entry.payload.kind === "handoff-ready");
      assert.equal(accepts.length, 1);
      assert.equal(continued.length, 1);
      assert.equal(continued[0].entry.payload.schema, "board/handoff-ready@1");
      assert.equal(continued[0].entry.payload.sourceEntryId, acceptance.id);
      const approved = continued[0].entry.payload.report;
      assert.deepEqual(approved, acceptance.payload.report);
      assert.equal((await verifiedReport(approved, boardURL, agentToken)).toString(), replacementText);
      await writeFile(path, "changed after handoff");
      await assert.rejects(verifiedReport(approved, boardURL, agentToken), /differs/);
      assert.ok(history.some(event => event.entry.payload.action === "raise-concern" && event.entry.payload.reason === concern));
    } finally {
      await browser.close();
    }
  });
  await withCoordinator(address.port, async () => {
    await withInbox([{ url: address.origin, name: "Quarterly report", approver }], async (link, request) => {
      const { runs: [saved] } = await (await request()).json();
      assert.equal(saved.status, "completed");
      assert.deepEqual(saved.actions, []);
      assert.equal(saved.thread.find(turn => turn.action === "confirm").message, "The report matches.");
      assert.equal(saved.thread.filter(turn => turn.action === "continue").length, 1);
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage();
        await page.goto(link.href);
        const following = page.getByRole("region", { name: "Following" });
        await expect(following.getByRole("link", { name: "View completed handoff" })).toBeVisible();
        await expect(following.getByRole("button")).toHaveCount(0);
        await following.getByText("Earlier replies").click();
        await expect(following.getByText("The report matches.")).toBeVisible();
      } finally {
        await browser.close();
      }
    });
  });
  const negotiatedPath = join(scratch, "negotiated-duty.db");
  const terms = "Check only the totals.";
  const proposalKey = randomUUID();
  const proposal = await withCoordinator("0", async () => {
    runAgent("request", instruction);
    const initial = await get(approver);
    const propose = offer(initial, "propose-terms");
    await act(propose, requester, { terms }, 403);
    await act(propose, approver, { terms: " " }, 400);
    const pending = await act(propose, approver, { terms }, 200, proposalKey);
    assert.equal(pending.dutyDisposition, "negotiating");
    assert.equal(offer(pending, "confirm"), undefined);
    assert.equal(offer(pending, "delegate"), undefined);
    assert.equal(offer(pending, "accept-duty"), undefined);
    await act(offer(initial, "confirm"), approver, {}, 409);
    const accept = offer(await get(requester), "accept-terms");
    await act(accept, approver, {}, 403);
    await act(offer(pending, "escalate-duty"), approver, { reason: "Check scope" });
    await act(accept, requester, {}, 409);
    return { propose, accept, initial, receipt: pending.receipt };
  }, report.id, negotiatedPath);
  await withCoordinator(address.port, async () => {
    await act(offer(await get(operator), "resume"), operator, { reason: "Continue negotiating" });
    const replay = await act(proposal.propose, approver, { terms }, 200, proposalKey);
    assert.deepEqual(replay.receipt, proposal.receipt);
    assert.equal(replay.terms.text, terms);
    assert.equal(offer(replay, "confirm"), undefined);
    assert.match(runAgent("resume"), /Check only the totals/);
    runAgent("counter", replay.terms.id, "Check totals and labels.");
    const counter = await get(approver);
    assert.equal(offer(counter, "accept-duty"), undefined);
    assert.ok(offer(counter, "agree-duty"));
    const revised = await act(offer(counter, "propose-terms"), approver, { terms: "Check labels only." });
    await act(proposal.accept, requester, {}, 409);
    agentRejects(/proposal changed/, "agree", replay.terms.id);
    runAgent("agree", revised.terms.id);
    const agreed = await get(approver);
    assert.equal(agreed.reviewRequest, revised.terms.text);
    assert.equal(agreed.dutyDisposition, "accepted");
    assert.equal(agreed.acceptanceEntryId, null);
    await act(offer(proposal.initial, "confirm"), approver, {}, 409);
    const delegate = offer(agreed, "delegate");
    await act(delegate, approver, { instruction }, 409);
    const link = await act(delegate, approver, { instruction: agreed.reviewRequest }, 201);
    assert.equal((await call("/duty", link.token, 200)).instruction, agreed.reviewRequest);
    assert.equal(offer(await get(requester), "continue"), undefined);
  }, report.id, negotiatedPath);

  await withCoordinator("0", async () => {
    runAgent("request", instruction);
    const initial = await get(approver);
    const pending = await act(offer(initial, "propose-terms"), approver, { terms });
    runAgent("reject", pending.terms.id);
    const rejected = await get(approver);
    assert.equal(rejected.dutyDisposition, "declined");
    assert.equal(rejected.reviewRequest, instruction);
    assert.equal(rejected.acceptanceEntryId, null);
    await act(offer(initial, "delegate"), approver, { instruction }, 409);
    assert.ok(offer(rejected, "delegate"));
  }, report.id, join(scratch, "rejected-terms.db"));

  const stoppedPath = join(scratch, "stopped-duty.db");
  const privateReason = "Unavailable for this review";
  const expiredInvite = await withCoordinator("0", async () => {
    assert.match(runAgent("request", instruction), /Waiting for a person/);
    const initial = await get(approver);
    const pending = await act(offer(initial, "propose-terms"), approver, { terms });
    const stale = offer(await get(requester), "accept-terms");
    const decline = offer(pending, "decline-duty");
    const key = randomUUID();
    const declined = await act(decline, approver, { reason: privateReason }, 200, key);
    assert.equal(declined.dutyDisposition, "declined");
    await act(stale, requester, {}, 409);
    assert.ok(!JSON.stringify(declined).includes(privateReason));
    assert.deepEqual((await act(decline, approver, { reason: privateReason }, 200, key)).receipt, declined.receipt);
    await act(decline, approver, { reason: "Another reason" }, 409, key);
    const event = (await board.history()).events.find(event => event.entry.id === declined.receipt.eventEntryId);
    assert.equal(event.entry.payload.action, "decline");
    assert.equal(event.entry.payload.reason, undefined);
    const escalate = offer(await get(approver), "escalate-duty");
    await act(escalate, approver, {}, 400);
    const held = await act(escalate, approver, { reason: "The owner must check the approval policy." });
    assert.equal(held.dutyDisposition, "escalated");
    assert.equal(held.status, "paused");
    assert.equal(held.holdReason, "The owner must check the approval policy.");
    await act(escalate, approver, { reason: "Stale" }, 409);
    await act(offer(await get(operator), "resume"), operator, { reason: "The owner checked the policy." });
    return invite();
  }, report.id, stoppedPath);
  const stoppedDatabase = new DatabaseSync(stoppedPath, { readOnly: true });
  try {
    assert.equal(stoppedDatabase.prepare("SELECT private_reason FROM file_control_events WHERE private_reason IS NOT NULL")
      .get().private_reason, privateReason);
  } finally {
    stoppedDatabase.close();
  }
  const futureClock = "const now = Date.now; Date.now = () => now() + 3_600_001;";
  const lifecycle = join(scratch, "duty-lifecycle.db");
  const dueAt = new Date(Date.now() + 1800_000).toISOString();
  const condition = "The accountant reconciled the ledger.";
  const evidence = "Signed statement received.";
  const evidenceKey = randomUUID();
  const saved = await withCoordinator("0", async () => {
    const request = offer(await get(requester), "request-review");
    for (const invalid of ["yesterday", "2020-01-01T00:00:00Z", "2099-02-30T00:00:00Z"]) {
      await act(request, requester, { instruction, dueAt: invalid }, 400);
    }
    runAgent("request", instruction, dueAt);
    const initial = await get(approver);
    assert.equal(initial.deadline, "soon");
    const first = await invite();
    assert.equal(first.expiresAt, dueAt);
    const proposal = await act(offer(await get(approver), "propose-terms"), approver, { terms, condition });
    assert.equal(proposal.terms.dueAt, dueAt);
    await call("/duty/report", first.token, 409);
    const agent = await get(requester);
    await act(offer(agent, "accept-terms"), requester, {});
    await act(offer(agent, "counter-terms"), requester, { terms }, 409);
    const waiting = await get(approver);
    assert.equal(waiting.dutyDisposition, "conditional");
    assert.match(runAgent("resume"), /accountant reconciled[\s\S]*operator to verify/);
    assert.equal(offer(waiting, "delegate"), undefined);
    await act(offer(initial, "confirm"), approver, {}, 409);
    const verify = offer(await get(operator), "record-evidence");
    await act(verify, approver, { evidence }, 403);
    await act(verify, operator, { evidence: " " }, 400);
    const verified = await act(verify, operator, { evidence }, 200, evidenceKey);
    assert.equal(verified.acceptanceEntryId, null);
    const ready = await get(approver);
    const link = await act(offer(ready, "delegate"), approver, { instruction: terms }, 201);
    return { verify, receipt: verified.receipt, link, ready };
  }, report.id, lifecycle);
  await withCoordinator(address.port, async () => {
    const replay = await act(saved.verify, operator, { evidence }, 200, evidenceKey);
    assert.deepEqual(replay.receipt, saved.receipt);
    assert.equal(replay.terms.evidence, evidence);
    assert.equal(replay.deadline, "overdue");
    await call("/duty", saved.link.token, 401);
    await act(offer(saved.ready, "confirm"), approver, {}, 409);
    await withInbox([{ name: "Overdue review", url: address.origin, operator }], async (_link, request) => {
      assert.equal((await (await request()).json()).runs[0].recovery, "overdue");
    });
    const expired = await get(requester);
    await act(offer(expired, "counter-terms"), requester, { terms }, 400);
    const extended = new Date(Date.now() + 7200_000).toISOString();
    runAgent("counter", expired.terms.id, terms, extended);
    const proposed = await get(approver);
    assert.equal(offer(proposed, "confirm"), undefined);
    assert.equal(proposed.terms.condition, condition);
    const accepted = await act(offer(proposed, "agree-duty"), approver, {});
    assert.equal(accepted.terms.dueAt, extended);
    assert.equal(accepted.terms.evidence, undefined);
    await act(saved.verify, operator, { evidence }, 409);
    await act(offer(await get(operator), "record-evidence"), operator, { evidence });
    const ready = await get(approver);
    assert.ok(offer(ready, "confirm"));
    await act(offer(ready, "propose-terms"), approver, { terms: "Check the revised ledger." });
    await act(offer(await get(requester), "reject-terms"), requester, {});
    const unresolved = await get(approver);
    assert.equal(unresolved.terms.status, "unresolved");
    assert.equal(offer(unresolved, "confirm"), undefined);
    assert.equal(offer(unresolved, "delegate"), undefined);
    await act(offer(await get(operator), "stop"), operator, { reason: "Cannot agree." });
    assert.deepEqual((await get(approver)).actions, []);
  }, report.id, lifecycle, ["--import", "data:text/javascript," + encodeURIComponent(futureClock)]);
  await withCoordinator(address.port, async () => {
    const expired = await get(approver);
    assert.equal(expired.dutyDisposition, "expired");
    assert.equal(expired.activeDelegation, null);
    await call("/duty", expiredInvite.token, 401);
    const issued = await invite();
    const [confirmation] = (await call("/duty", issued.token, 200)).actions;
    const stopped = await act(offer(await get(operator), "stop"), operator, { reason: "The report is no longer needed." });
    assert.equal(stopped.status, "stopped");
    assert.deepEqual(stopped.actions, []);
    await act(confirmation, issued.token, {}, 409);
    agentRejects(/run is stopped/, "request", instruction);
    assert.match(runAgent("resume"), /Run stopped/);
    assert.equal((await board.browse({ kind: "acceptance", sourceEntryId: report.id })).entries.length, 0);
  }, report.id, stoppedPath, ["--import", "data:text/javascript," + encodeURIComponent(futureClock)]);

  await withCoordinator("0", async () => {
    runAgent("request", instruction);
    await testInbox(address.origin, operator, approver);
    assert.equal((await get(operator)).acceptanceEntryId, null);
  }, report.id, join(scratch, "inbox-duty.db"));

  const raceReport = await board.post({ ...typedResult, task: "stop-race" });
  const gate = join(scratch, "release-handoff-reply");
  const delayReply = `
    import { access } from "node:fs/promises";
    import { setTimeout as delay } from "node:timers/promises";
    const original = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      const response = await original(url, options);
      if (response.ok && options?.body && JSON.parse(options.body).payload?.kind === "handoff-ready") {
        for (;;) {
          try { await access(${JSON.stringify(gate)}); break; } catch { await delay(20); }
        }
      }
      return response;
    };
  `;
  await withCoordinator("0", async () => {
    const issued = await invite();
    const duty = await call("/duty", issued.token, 200);
    await act(offer(duty, "decline"), issued.token, {});
    assert.equal((await get(operator)).disposition, "declined");
    const accepted = await act(offer(await get(approver), "confirm"), approver, {});
    assert.equal(accepted.disposition, null);
    assert.ok((await board.history()).events.some(event => event.entry.payload.action === "decline" &&
      event.entry.payload.sourceEntryId === raceReport.id));
    const continueOffer = offer(await get(requester), "continue");
    const key = randomUUID();
    const continuing = act(continueOffer, requester, {}, 200, key);
    try {
      await expect.poll(async () => (await board.browse({
        kind: "handoff-ready", sourceEntryId: accepted.acceptanceEntryId,
      })).entries.length).toBe(1);
      const stopping = await get(operator);
      assert.equal(stopping.handoff, "outcome-unknown");
      const pending = await act(continueOffer, requester, {}, 202, key);
      assert.equal(pending.receipt.handoffEntryId, undefined);
      const stopped = await act(offer(stopping, "stop"), operator, { reason: "Hold all further work." }, 202);
      assert.equal(stopped.receipt.eventEntryId, undefined);
      assert.equal(stopped.status, "stopped");
      assert.equal(stopped.handoff, "outcome-unknown");
    } finally {
      await writeFile(gate, "");
      await continuing;
    }
    const stopped = await get(operator);
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.handoff, "published");
    assert.equal((await act(continueOffer, requester, {}, 200, key)).receipt.handoffEntryId, stopped.handoffEntryId);
    await act(continueOffer, requester, {}, 409);
  }, raceReport.id, join(scratch, "in-flight-duty.db"), ["--import", "data:text/javascript," + encodeURIComponent(delayReply)]);
  const failed = join(scratch, "first-send");
  const failFirst = `
    import { writeFile, access } from "node:fs/promises";
    import { setTimeout as delay } from "node:timers/promises";
    const original = globalThis.fetch;
    let first = true;
    globalThis.fetch = async (url, options) => {
      if (first && options?.body && JSON.parse(options.body).payload?.kind === "handoff-ready") {
        first = false;
        await writeFile(${JSON.stringify(failed)}, "");
        for (;;) {
          try { await access(${JSON.stringify(failed + ".release")}); break; } catch { await delay(20); }
        }
        throw new TypeError("First send failed");
      }
      return original(url, options);
    };
  `;
  await withCoordinator("0", async () => {
    const accepted = await act(offer(await get(approver), "confirm"), approver, {});
    const sending = act(offer(await get(requester), "continue"), requester, {}, 202);
    try {
      await expect.poll(() => readFile(failed).then(() => true, () => false)).toBe(true);
      await act(offer(await get(operator), "stop"), operator, { reason: "Cancel delivery." }, 202);
    } finally {
      await writeFile(failed + ".release", "");
      await sending;
    }
    assert.equal((await get(operator)).status, "stopped");
    assert.equal((await board.browse({ kind: "handoff-ready", sourceEntryId: accepted.acceptanceEntryId })).entries.length, 0);
    await withInbox([{ url: address.origin, name: "Stopped handoff", operator }], async (_, request) => {
      const { runs } = await (await request()).json();
      assert.equal(runs[0].recovery, "uncertain");
      assert.equal(runs[0].status, "stopped");
      assert.ok(runs[0].actions.every(action => action.action === "sync-activity"));
    });
  }, raceReport.id, join(scratch, "failed-send.db"), ["--import", "data:text/javascript," + encodeURIComponent(failFirst)]);
  const observer = secret();
  coordinatorEnv.LINDA_OBSERVER_TOKEN = observer;
  const oversightPath = join(scratch, "oversight.db");
  const objection = { reason: "Missing calculation", evidence: "Private calculation sheet 123" };
  const challengeKey = randomUUID();
  const suspended = await withCoordinator("0", async () => {
    runAgent("request", instruction);
    const link = await invite();
    const before = await get(observer);
    assert.deepEqual(before.actions.map(item => item.action), ["challenge"]);
    assert.equal(before.sha256, hash(reportText));
    for (const field of ["report", "thread", "reviewRequest", "boardUrl", "task"]) assert(!Object.hasOwn(before, field));
    const challenge = offer(before, "challenge");
    const confirm = offer(await get(approver), "confirm");
    await act(confirm, observer, {}, 403);
    await act(challenge, approver, objection, 403);
    await act(challenge, observer, { reason: objection.reason }, 400);
    const held = await act(challenge, observer, objection, 200, challengeKey);
    assert.equal(held.status, "challenged");
    assert.equal(held.actions.length, 0);
    const event = await board.entry(held.receipt.eventEntryId);
    assert.equal(event.payload.actor, "observer");
    assert(!JSON.stringify(event).includes(objection.evidence));
    assert(!JSON.stringify(await get(requester)).includes(objection.evidence));
    return { link, confirm, challenge, receipt: held.receipt };
  }, report.id, oversightPath);
  await withCoordinator("0", async () => {
    assert.deepEqual((await act(suspended.challenge, observer, objection, 200, challengeKey)).receipt, suspended.receipt);
    const held = await get(operator);
    assert.equal(held.objection.evidence, objection.evidence);
    assert.equal(offer(held, "resume"), undefined);
    assert.deepEqual((await get(approver)).actions, []);
    await call("/duty/report", suspended.link.token, 409);
    await act(offer(held, "dismiss"), observer, { reason: "Ignore" }, 403);
    await act(offer(held, "dismiss"), operator, { reason: "Verified against the ledger" });
    await call("/duty", suspended.link.token, 409);
    await act(suspended.confirm, approver, {}, 409);
    await act(suspended.challenge, observer, objection, 409);
    await act(offer(await get(approver), "confirm"), approver, {});
    const proceed = offer(await get(requester), "continue");
    await act(offer(await get(observer), "challenge"), observer, objection);
    await act(proceed, requester, {}, 409);
    await act(offer(held, "dismiss"), operator, { reason: "Stale" }, 409);
    const stopped = await act(offer(await get(operator), "uphold"), operator, { reason: "Do not release" });
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.objection.resolution, "uphold");
    assert.equal(stopped.handoff, "not-started");
    assert.deepEqual((await get(requester)).actions, []);
  }, report.id, oversightPath);
  coordinatorEnv.LINDA_OBSERVER_VETO = "1";
  await withCoordinator("0", async () => {
    await withInbox([{ name: "Audit", url: address.origin, observer }], async (link, request) => {
      const [watch] = (await (await request()).json()).runs;
      assert.deepEqual(watch.actions.map(item => item.action), ["challenge", "veto"]);
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage();
        await page.goto(link.href);
        await page.locator("#following").getByText("More options").click();
        await page.getByRole("button", { name: "Veto this report" }).click();
        const dialog = page.getByRole("dialog");
        await dialog.getByLabel("Reason").fill(objection.reason);
        await dialog.getByLabel("Evidence checked").fill(objection.evidence);
        await dialog.getByRole("button", { name: "Veto this report" }).click();
        await expect(page.locator("#following")).toContainText("Stopped");
        assert.deepEqual((await get(operator)).actions, []);
      } finally {
        await browser.close();
      }
    });
  }, report.id, join(scratch, "veto.db"));
  delete coordinatorEnv.LINDA_OBSERVER_TOKEN;
  delete coordinatorEnv.LINDA_OBSERVER_VETO;

  console.log("Human duty responses and operator holds fenced stale offers. Stop preserved the known outcome of a handoff already in flight.");
}
