import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { Whiteboard } from "../shared/whiteboard.mjs";

const exec = promisify(execFile);
const script = fileURLToPath(new URL("../examples/managed-draft-worker.mjs", import.meta.url));

test("the editor retries an interrupted review and approves the exact artifact", async ({ page }) => {
  test.setTimeout(60_000);
  const env = process.env;
  const path = "/boards/" + env.WHITEBOARD_E2E_WORKFLOW_BOARD;
  const url = env.WHITEBOARD_E2E_URL + "/api" + path;
  const manager = new Whiteboard(url, env.WHITEBOARD_E2E_WORKFLOW_MANAGER);
  const original = new Whiteboard(url, env.WHITEBOARD_E2E_WORKFLOW_REVIEWER);
  const replacement = new Whiteboard(url, env.WHITEBOARD_E2E_WORKFLOW_REPLACEMENT);
  const worker = (role, token, mode = "--once") => exec(process.execPath, [script, role, mode], {
    env: { ...env, BOARD_URL: url, BOARD_TOKEN: token },
  });

  await page.goto(path);
  await page.getByLabel("Access token").fill(env.WHITEBOARD_E2E_WORKFLOW_MANAGER);
  await page.getByRole("button", { name: "Connect" }).click();
  await page.getByRole("button", { name: "Runs", exact: true }).click();
  await page.getByRole("button", { name: "New draft", exact: true }).click();
  const form = page.getByRole("dialog", { name: "New draft" });
  await form.getByLabel("Title").fill("Release note");
  await form.getByLabel("Draft", { exact: true }).fill("  the draft is ready  ");
  await form.getByRole("button", { name: "Start run" }).click();
  await expect(page.getByRole("heading", { name: "Release note", exact: true })).toBeVisible();
  const permalink = page.url();
  const id = new URL(permalink).pathname.split("/").at(-1);

  await worker("draft", env.WHITEBOARD_E2E_WORKFLOW_WRITER);
  await expect(worker("review", env.WHITEBOARD_E2E_WORKFLOW_REVIEWER, "--stop-after-claim")).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining("Stopped after claiming work"),
  });
  const stalled = (await manager.run(id)).active;
  await expect(replacement.nextRun("review")).resolves.toBeNull();
  await expect.poll(() => replacement.nextRun("review"), { timeout: 20_000, intervals: [500] }).toEqual({ id });
  await expect(worker("review", env.WHITEBOARD_E2E_WORKFLOW_REPLACEMENT, "--stop-after-claim")).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining("Stopped after claiming work"),
  });
  const retry = page.getByRole("button", { name: "Retry step", exact: true });
  await expect(retry).toBeVisible({ timeout: 20_000 });
  await retry.click();
  await expect(retry).toBeHidden();
  await worker("review", env.WHITEBOARD_E2E_WORKFLOW_REPLACEMENT);
  await expect(original.runAction(id, "complete", { attempt: stalled, output: "stale output" })).rejects.toMatchObject({
    status: 409, code: "claim_expired",
  });
  await expect(page.getByText("Review draft · Original reviewer · Lease expired")).toBeVisible();
  await expect(page.getByText("Review draft · Replacement reviewer · Completed")).toBeVisible();

  await page.getByRole("button", { name: "Request changes", exact: true }).click();
  const change = page.getByRole("dialog", { name: "Request changes" });
  await change.getByLabel("What should change?").fill("Use the final wording.");
  await change.getByLabel("Replacement draft (optional)").fill("  the final draft is ready  ");
  await change.getByRole("button", { name: "Send to writer" }).click();
  await expect(page.getByRole("heading", { name: "Revise draft", exact: true })).toBeVisible();
  await worker("draft", env.WHITEBOARD_E2E_WORKFLOW_WRITER);
  await worker("review", env.WHITEBOARD_E2E_WORKFLOW_REPLACEMENT);
  await expect(page.getByRole("heading", { name: "Awaiting approval", exact: true })).toBeVisible();

  const before = await manager.run(id);
  const downloadEvent = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download revised draft" }).click();
  const download = await downloadEvent;
  expect(await readFile(await download.path(), "utf8")).toBe("The final draft is ready.");
  const approval = page.getByRole("button", { name: "Approve draft", exact: true });
  const feedback = page.getByRole("heading", { name: "Review feedback", exact: true });
  const assertDecisionFollowsFeedback = async () => {
    const box = await feedback.boundingBox();
    expect((await approval.boundingBox()).y).toBeGreaterThan(box.y + box.height);
  };
  await assertDecisionFollowsFeedback();
  await page.setViewportSize({ width: 390, height: 844 });
  await assertDecisionFollowsFeedback();
  await approval.click();
  await expect(page.getByRole("heading", { name: "Approved", exact: true })).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL(permalink);
  await expect(page.getByText("Approved by Editor", { exact: true })).toBeVisible();
  const approved = await manager.run(id);
  expect(approved).toMatchObject({ status: "approved", draft: before.draft, review: before.review });
  expect(approved.attempts.find(attempt => attempt.id === stalled).output).toBeUndefined();
  expect(approved.attempts.filter(attempt => attempt.decision?.action === "approve")).toHaveLength(1);
});
