import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

test("board files can be uploaded, listed and downloaded using board access", async ({ page, request }) => {
  const slug = process.env.WHITEBOARD_E2E_BOARD;
  const path = "/boards/" + slug;
  const name = "meeting notes #1.txt";
  const bytes = Buffer.from("Notes from the whiteboard\n");
  const listPath = "/files/" + slug;
  const headers = { Authorization: "Bearer " + process.env.WHITEBOARD_E2E_OBSERVER_TOKEN };

  async function connect(token) {
    await page.goto(path);
    await page.getByLabel("Access token").fill(token);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByRole("button", { name: "Files", exact: true }).click();
  }
  await connect(process.env.WHITEBOARD_E2E_BROWSER_TOKEN);
  const files = page.getByRole("region", { name: "Files", exact: true });
  await expect(files.getByText("No files uploaded yet.")).toBeVisible();
  await page.goto(path + "?view=files");
  await expect(files).toBeVisible();
  await expect(page).toHaveURL(path + "/files");
  await page.reload();
  await expect(files).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).not.toBeFocused();
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  await expect(page).toHaveURL(path + "/activity");
  await page.goBack();
  await expect(files).toBeVisible();
  await page.goForward();
  await expect(page.getByRole("region", { name: "Activity", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Files", exact: true }).click();

  const choose = files.getByLabel("Choose a file");
  await choose.setInputFiles({ name, mimeType: "text/plain", buffer: bytes });
  await files.getByRole("button", { name: "Upload", exact: true }).click();
  await expect(files.getByText(name, { exact: true })).toBeVisible();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await files.getByRole("button", { name: "Copy link for " + name, exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Copied link for " + name })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText()))
    .toBe(new URL(listPath + "/" + encodeURIComponent(name), page.url()).href);

  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await connect(process.env.WHITEBOARD_E2E_OBSERVER_TOKEN);
  await expect(choose).toBeHidden();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    files.getByRole("button", { name: "Download " + name, exact: true }).click(),
  ]);
  expect(download.suggestedFilename()).toBe(name);
  expect(await readFile(await download.path())).toEqual(bytes);

  expect((await request.get(listPath)).status()).toBe(401);
  expect((await request.put(listPath + "/readonly.txt", { headers, data: bytes })).status()).toBe(403);
});
