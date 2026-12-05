import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("a board manager can issue, observe and revoke an agent credential", async ({ page, request }) => {
  const slug = process.env.WHITEBOARD_E2E_BOARD;
  const path = "/boards/" + slug;
  const api = "/api" + path;
  const agents = api + "/agents";
  const auth = token => ({ Authorization: "Bearer " + token });
  const requestHeaders = token => ({ ...auth(token), "Idempotency-Key": randomUUID() });
  const name = "Release agent";
  const manager = process.env.WHITEBOARD_E2E_MANAGER_TOKEN;
  const maintainer = process.env.WHITEBOARD_E2E_BROWSER_TOKEN;

  const denied = await request.post(agents, { headers: auth(maintainer), data: { name } });
  expect(denied.status()).toBe(403);

  await page.goto(path + "/agents");
  await page.getByLabel("Access token").fill(manager);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  const panel = page.getByRole("region", { name: "Agents", exact: true });
  await expect(panel.getByText("No agents connected yet.")).toBeVisible();
  await panel.getByLabel("Agent name").fill(name);
  await panel.getByRole("button", { name: "Add agent", exact: true }).click();
  await expect(panel.getByLabel("Board API URL")).toHaveValue(new URL(api, page.url()).href);
  const token = await panel.getByLabel("Agent token").inputValue();
  expect(token).toBeTruthy();
  await panel.getByRole("button", { name: "Done", exact: true }).click();
  await expect(panel.getByLabel("Agent token")).toBeHidden();

  const details = await request.get(api, { headers: auth(token) });
  expect(await details.json()).toMatchObject({ actor: name, permissions: ["post", "take"] });
  expect((await request.get(agents, { headers: auth(token) })).status()).toBe(403);
  const work = await request.post(api + "/entries", {
    headers: requestHeaders(maintainer), data: { payload: {
      kind: "work", action: "uppercase", task: randomUUID(), text: "Hello agent",
    } },
  });
  expect(work.status()).toBe(201);
  const worker = fileURLToPath(new URL("../examples/uppercase-worker.mjs", import.meta.url));
  await promisify(execFile)(process.execPath, [worker], {
    env: { ...process.env, BOARD_URL: new URL(api, page.url()).href, BOARD_TOKEN: token },
    timeout: 15_000,
  });
  const history = await request.get(api + "/history", { headers: auth(maintainer) });
  expect((await history.json()).events).toContainEqual(expect.objectContaining({
    actor: name,
    entry: expect.objectContaining({ payload: expect.objectContaining({
      sourceEntryId: (await work.json()).id, text: "HELLO AGENT",
    }) }),
  }));

  await page.reload();
  await expect(panel.getByText(/Last activity/)).toBeVisible();
  await expect(panel.getByLabel("Agent token")).toBeHidden();
  await panel.getByRole("button", { name: "Revoke access for " + name }).click();
  await expect(panel.getByText(/Revoked/, { exact: false })).toBeVisible();
  expect((await request.get(api, { headers: auth(token) })).status()).toBe(401);
});
