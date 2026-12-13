import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";

const binary = process.argv[2];
const live = process.argv[3] === "--live";
const oversight = process.argv[3] === "--oversight";
if (!binary) throw new Error("Usage: node e2e/rehearsal.mjs <whiteboard-linda> [--live | --oversight]");

const script = fileURLToPath(new URL("../examples/linda-rehearsal.mjs", import.meta.url));
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
let browser, child, closed, lines;
let step = "launching Chromium";

try {
  const { OPENAI_API_KEY, ...browserEnv } = process.env;
  browser = await chromium.launch({ timeout: 10_000, env: browserEnv });
  step = "starting the rehearsal";
  child = spawn(process.execPath, [script, binary, ...process.argv.slice(3)], { stdio: ["ignore", "pipe", "ignore"] });
  closed = once(child, "close").catch(() => [null]);
  lines = createInterface({ input: child.stdout });
  const stdout = lines[Symbol.asyncIterator]();

  async function waitForLine(expected) {
    for (;;) {
      const { value, done } = await stdout.next();
      assert(!done, "Rehearsal ended before the expected message");
      if (value.includes(expected)) return;
    }
  }

  async function rehearse() {
    const { value } = await stdout.next();
    const link = /^Private inbox (http:\/\/127\.0\.0\.1:\d+\/#[\w-]+)$/.exec(value)?.[1];
    assert(link, "Expected a private inbox link");

    step = "opening the inbox";
    const context = await browser.newContext();
    const inbox = await context.newPage();
    inbox.setDefaultTimeout(10_000);
    await inbox.goto(link);
    const duties = inbox.getByRole("region", { name: "Review requests" });
    await expect(button(duties, "I can’t help")).toHaveCount(0);
    await duties.getByText("Inspect run").click();
    await expect(duties.getByRole("link", { name: "Open board Activity" })).toBeVisible();
    await button(duties, "Prepare my review").click();
    step = "opening the private review";
    const [review] = await Promise.all([
      inbox.waitForEvent("popup"),
      inbox.getByRole("link", { name: "Open review" }).click(),
    ]);
    review.setDefaultTimeout(10_000);
    const invitation = review.locator("#instruction");
    await expect(invitation).toBeVisible();
    const first = await invitation.innerText();
    if (!live) assert.match(first, /Could you check that North and South/);
    await review.setViewportSize({ width: 390, height: 844 });
    await expect(review.locator("#preview")).toContainText(live ? "30" : "Total: 30");
    assert(await review.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const [download] = await Promise.all([
      review.waitForEvent("download"),
      button(review, "Download report").click(),
    ]);
    assert((await readFile(await download.path())).length > 0, "Downloaded report was empty");

    step = "requesting a revision";
    const feedback = live ? "Please add a line that says exactly: Checksum 12 + 18 = 30" : "Please show the calculation.";
    if (oversight) {
      step = "handling a challenge after confirmation";
      await button(review, "Looks good").click();
      await waitForLine("An independent checker suspended handoff");
      await inbox.bringToFront();
      await inbox.reload();
      const attention = inbox.locator("#operator-recovery");
      await expect(attention).toContainText("no calculation line");
      await expect(button(attention, "Resume run")).toHaveCount(0);
      await button(attention, "Ask for a revision").click();
      const dialog = inbox.getByRole("dialog");
      await dialog.getByLabel("Reason").fill(feedback);
      await button(dialog, "Ask for a revision").click();
    } else {
      await review.getByLabel("What do you think?").fill(feedback);
      await button(review, "Request changes").click();
      await expect(review.getByRole("heading", { name: "Changes requested" })).toBeVisible();
    }
    await waitForLine("Revision ready");
    await inbox.bringToFront();
    await expect(duties.locator(".turn .note")).toHaveCount(oversight ? 4 : 3, { timeout: 10_000 });
    await expect(duties.locator(".turn .note")).toHaveText([
      first, ...(oversight ? ["The report omits the calculation."] : []), feedback, live ? /\S/ : /I added the calculation/,
    ]);
    if (oversight) await duties.getByText("Earlier replies").click();
    await expect(duties.getByRole("link", { name: /Report entry/ })).toHaveCount(2);
    await button(duties, "Prepare my review").click();
    const [revision] = await Promise.all([
      inbox.waitForEvent("popup"),
      inbox.getByRole("link", { name: "Open review" }).click(),
    ]);
    await expect(revision.locator("#preview")).toContainText(live ? "Checksum 12 + 18 = 30" : "Calculation: 12 + 18 = 30");
    await expect(revision.getByText(feedback)).toHaveCount(0);
    step = "confirming the review";
    await revision.getByLabel("What do you think?").fill("The totals match.");
    // Force one poll to land during the outage, even on a fast coordinator restart.
    if (!live) await inbox.route("**/inbox", route => route.fulfill({
      json: { runs: [{ name: "Regional report", role: "approver", unavailable: true, actions: [] }] },
    }), { times: 1 });
    await button(revision, "Looks good").click();
    await expect(revision.getByRole("heading", { name: "Confirmation recorded" })).toBeVisible();

    step = "waiting for the coordinator to restart";
    await waitForLine("Coordinator restarted");

    step = "retrying the uncertain handoff";
    await inbox.bringToFront();
    if (!live) await expect(inbox.getByText("Unreachable coordinators")).toBeVisible({ timeout: 10_000 });
    const recovery = inbox.getByRole("region", { name: "Needs attention" });
    await expect(recovery.getByText("Uncertain", { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(button(recovery, "Retry")).toBeVisible();
    await expect(inbox.getByRole("link", { name: "Open review" })).toHaveCount(0);
    step = "refreshing an uncertain handoff with the inbox button";
    const [snapshot] = await Promise.all([
      inbox.waitForResponse(response => response.url().endsWith("/inbox")),
      button(inbox, "Refresh").click(),
    ]);
    const { runs } = await snapshot.json();
    assert(runs.some(run => run.recovery === "uncertain" && run.actions.some(item => item.action === "retry")));
    await expect(button(inbox, "Refresh")).toBeEnabled();
    await expect(button(recovery, "Retry")).toBeEnabled();
    if (!live) {
      step = "retaining a disabled recovery during a failed refresh";
      await inbox.route("**/inbox", route => route.fulfill({ status: 503 }), { times: 1 });
      await button(inbox, "Refresh").click();
      await expect(inbox.getByText(/Showing the last update/)).toBeVisible();
      await expect(recovery.getByText("Uncertain", { exact: true })).toBeVisible();
      await expect(button(recovery, "Retry")).toBeDisabled();
      await button(inbox, "Refresh").click();
      await expect(button(recovery, "Retry")).toBeEnabled();
    }
    step = "reloading the browser tab with an uncertain handoff";
    await inbox.reload();
    assert.equal(new URL(inbox.url()).hash, "");
    const other = await inbox.context().newPage();
    await other.goto(inbox.url());
    await expect(other.getByText("Open the original inbox link to connect.")).toBeVisible();
    await other.close();
    await inbox.bringToFront();
    await expect(recovery.getByText("Uncertain", { exact: true })).toBeVisible();
    await expect(button(recovery, "Retry")).toBeEnabled();
    await expect(recovery.getByText("The totals match.")).toBeVisible();
    await expect(recovery.getByText(feedback, { exact: true })).toBeVisible();
    await recovery.getByText("Earlier replies").click();
    await expect(recovery.getByText(first, { exact: true })).toBeVisible();
    await button(recovery, "Retry").click();

    step = "verifying the recovered handoff";
    await waitForLine("Recovered exactly one handoff");
    const [code] = await closed;
    assert.equal(code, 0);
  }

  await Promise.race([
    rehearse(),
    delay(live ? 150_000 : 60_000, undefined, { ref: false }).then(() => { throw new Error("Rehearsal timed out"); }),
  ]);
  console.log("Recovered exactly one handoff through the browser rehearsal.");
} catch {
  // Playwright errors can contain the private URLs used for navigation.
  console.error(`Browser rehearsal failed while ${step}.`);
  process.exitCode = 1;
} finally {
  lines?.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    const stopped = await Promise.race([closed.then(() => true), delay(5_000, false, { ref: false })]);
    if (!stopped) child.kill("SIGKILL");
  }
  await browser?.close();
}
