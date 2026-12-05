import { expect, test } from "@playwright/test";

test("Managers can register schema versions and inspect API-registered definitions", async ({ page, request, browser }) => {
  const path = "/boards/" + process.env.WHITEBOARD_E2E_SCHEMAS_BOARD;
  const api = "/api" + path + "/schemas";
  const auth = token => ({ Authorization: "Bearer " + token });
  const manager = process.env.WHITEBOARD_E2E_SCHEMA_MANAGER_TOKEN;
  const reader = process.env.WHITEBOARD_E2E_SCHEMA_READER_TOKEN;
  const exactNumber = "9007199254740993";
  const definition = '{"type":"object","properties":{"issue":{"const":' + exactNumber + '}}}';
  const seed = (id, schema = "{}") => request.post(api, {
    headers: { ...auth(manager), "Content-Type": "application/json" },
    data: '{"id":' + JSON.stringify(id) + ',"definition":' + schema + '}',
  });
  await page.goto(path + "/schemas");
  await page.getByLabel("Access token").fill(manager);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page).toHaveURL(path + "/schemas");
  const panel = page.getByRole("region", { name: "Schemas" });
  await expect(panel.getByRole("status")).toHaveText("No schemas registered yet.");
  await expect(await seed("board/api-number@1", definition)).toBeOK();
  for (let i = 0; i < 49; i++) {
    await expect(await seed("board/seed-" + String(i).padStart(2, "0") + "@1")).toBeOK();
  }
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await panel.getByText("board/api-number@1", { exact: true }).click();
  await expect(panel.getByLabel("Schema definition for board/api-number@1")).toContainText(exactNumber);
  const open = panel.getByRole("button", { name: "Register schema", exact: true });
  const dialog = page.getByRole("dialog", { name: "Register schema" });
  const id = dialog.getByLabel("Schema ID");
  const editor = dialog.getByLabel("JSON Schema definition");
  const register = dialog.getByRole("button", { name: "Register schema", exact: true });
  await open.click();
  await expect(id).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
  await open.click();
  await id.fill("board/ui-bug@1");
  await editor.fill('{"type":42}');
  await register.click();
  await expect(dialog.getByRole("alert")).toContainText("invalid schema definition");
  await editor.fill(definition);
  await register.click();
  await expect(dialog).toBeHidden();
  const more = panel.getByRole("button", { name: "Load more schemas" });
  await more.click();
  await panel.getByText("board/ui-bug@1", { exact: true }).click();
  await expect(panel.getByLabel("Schema definition for board/ui-bug@1")).toContainText(exactNumber);
  await expect(more).toBeHidden();

  await open.click();
  await id.fill("board/ui-bug@1");
  await editor.fill(definition);
  await register.click();
  await expect(dialog.getByRole("alert")).toContainText("this schema version already exists");
  await id.fill("board/ui-bug@2");
  await register.click();
  await expect(dialog).toBeHidden();
  await page.reload();
  await expect(page).toHaveURL(path + "/schemas");
  await more.click();
  await expect(panel.getByText("board/ui-bug@2", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Access", exact: true }).click();
  await expect(page).toHaveURL(path + "/access");
  await page.goBack();
  await expect(page).toHaveURL(path + "/schemas");
  await expect(panel.getByText("board/api-number@1", { exact: true })).toBeVisible();

  const observer = await browser.newContext();
  try {
    const view = await observer.newPage();
    await view.goto(path + "/schemas");
    await view.getByLabel("Access token").fill(reader);
    await view.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(view).toHaveURL(path);
    await expect(view.getByRole("button", { name: "Schemas", exact: true })).toBeHidden();
    expect((await request.get(api, { headers: auth(reader) })).status()).toBe(403);
  } finally {
    await observer.close();
  }
});
