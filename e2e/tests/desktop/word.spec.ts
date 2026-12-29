import { execFileSync } from "node:child_process";
import { expect, test } from "../../fixtures/desktop";

test("Word suggests changes and keeps a 2 by 2 table", async ({ desktop, page }) => {
  const file = desktop.file("Draft.docx");
  await desktop.open(file);
  const canvas = page.locator(".document-frame .paged-editor__page").first();
  await expect(canvas).toBeVisible();
  await canvas.click({ position: { x: 120, y: 112 } });
  await page.keyboard.type("Quarterly Report");
  await page.keyboard.press("Enter");
  const frame = page.locator(".document-frame");
  await expect(canvas.getByRole("paragraph")).toHaveCount(2);
  const editing = frame.getByRole("button", { name: "Editing", exact: true });
  const suggesting = frame.getByRole("button", { name: "Suggesting", exact: true });
  await editing.click();
  await frame.getByRole("menuitemradio", { name: /Suggesting/ }).click();
  await expect(suggesting).toBeVisible();
  await page.keyboard.type("Suggested change");
  await expect(canvas).toContainText("Suggested change");

  await suggesting.click();
  await frame.getByRole("menuitemradio", { name: /Editing/ }).click();
  await expect(editing).toBeVisible();
  await page.keyboard.press("Enter");
  await frame.getByRole("menuitem", { name: "Insert" }).click();
  const menu = frame.getByRole("menuitem", { name: "Table" });
  await menu.hover();
  const grid = frame.getByRole("grid", { name: "Table size selector" });
  await expect(grid).toBeVisible();
  await grid.getByRole("gridcell", { name: "2 columns, 2 rows" }).click();
  await expect(grid).not.toBeVisible();
  await desktop.save();
  const xml = execFileSync("unzip", ["-p", file, "word/document.xml"], { encoding: "utf8" });
  const insertions = [...xml.matchAll(/<w:ins [^>]+>([\s\S]*?)<\/w:ins>/g)]
    .map((change) => change[1].replace(/<[^>]*>/g, ""))
    .join("");
  expect(insertions).toBe("Suggested change");
  expect(xml).toContain('w:author="Local author"');
  expect(xml).toMatch(/<w:tbl[ >]/);
  expect(xml.match(/<w:tc[ >]/g)).toHaveLength(4);
  expect(xml.replace(/<[^>]*>/g, "")).toContain("Suggested change");
});
test("Word comments stay attached to the selected text after saving", async ({ desktop, page }) => {
  const file = desktop.file("Draft.docx");
  await desktop.open(file);
  const canvas = page.locator(".document-frame .paged-editor__page").first();
  await expect(canvas).toBeVisible();
  await canvas.click({ position: { x: 120, y: 112 } });
  await page.keyboard.type("Quarterly Report");
  await page.keyboard.press("Meta+a");
  await page.getByRole("button", { name: "Add comment" }).first().click();
  const comment = page.getByRole("textbox", { name: "Add a comment..." });
  await comment.fill("Check the revenue totals");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(comment).not.toBeVisible();
  await desktop.save();
  expect(execFileSync("unzip", ["-p", file, "word/comments.xml"], { encoding: "utf8" })).toContain(
    "Check the revenue totals",
  );
  expect(execFileSync("unzip", ["-p", file, "word/document.xml"], { encoding: "utf8" })).toContain(
    "commentRangeStart",
  );
});

test("Word paginated header, footer and body are saved as distinct parts", async ({
  desktop,
  page,
}) => {
  // Keep both margins in view. An automatic scroll to the caret during a
  // double-click can otherwise move its second click back onto the body.
  await page.setViewportSize({ width: 1440, height: 1480 });
  const file = desktop.file("Letter.docx");
  await desktop.open(file);
  const canvas = page.locator(".document-frame .paged-editor__page").first();
  await expect(canvas).toBeVisible();
  await canvas.click({ position: { x: 120, y: 112 } });
  await page.keyboard.type("Body of test document");
  const frame = page.locator(".document-frame");
  await expect(canvas).toContainText("Body of test document");
  await canvas.dblclick({ position: { x: 135, y: 45 } });
  await expect(frame.getByText("Header", { exact: true })).toBeVisible();
  await page.keyboard.type("Quarterly summary");
  await expect(canvas.getByRole("region", { name: "Page header" })).toContainText(
    "Quarterly summary",
  );
  await canvas.click({ position: { x: 120, y: 112 } });
  await expect(frame.getByText("Header", { exact: true })).not.toBeVisible();
  await expect(canvas).toBeInViewport({ ratio: 0.99 });
  const bounds = await canvas.boundingBox();
  if (!bounds) throw Error("Missing page");
  await canvas.dblclick({ position: { x: 130, y: bounds.height - 48 } });
  await expect(frame.getByText("Footer", { exact: true })).toBeVisible();
  await page.keyboard.type("Internal");
  await expect(canvas.getByRole("region", { name: "Page footer" })).toContainText("Internal");
  await canvas.click({ position: { x: 120, y: 112 } });
  await expect(frame.getByText("Footer", { exact: true })).not.toBeVisible();
  await desktop.save();
  const parts = execFileSync("unzip", ["-Z1", file], { encoding: "utf8" }).split("\n");
  const xml = (name: string) =>
    execFileSync("unzip", ["-p", file, name], { encoding: "utf8" }).replace(/<[^>]*>/g, "");
  expect(xml("word/document.xml")).toContain("Body of test document");
  const header = parts.find((x) => /word\/header.*\.xml$/.test(x));
  const footer = parts.find((x) => /word\/footer.*\.xml$/.test(x));
  expect(header).toBeTruthy();
  expect(footer).toBeTruthy();
  expect(xml(header ?? "")).toContain("Quarterly summary");
  expect(xml(footer ?? "")).toContain("Internal");
});

test("Word embeds an image and keeps the drawing after a text edit", async ({ desktop, page }) => {
  const file = desktop.file("Illustrated.docx");
  await desktop.open(file);
  const canvas = page.locator(".document-frame .paged-editor__page").first();
  await expect(canvas).toBeVisible();
  await canvas.click({ position: { x: 120, y: 112 } });
  await page.keyboard.type("Notes");
  await page.keyboard.press("Enter");
  const frame = page.locator(".document-frame");
  await frame.getByRole("menuitem", { name: "Insert" }).click();
  const filePicker = page.waitForEvent("filechooser", { timeout: 6000 });
  await frame.getByRole("menuitem", { name: "Image" }).click();
  await (await filePicker).setFiles("./src-tauri/icons/icon.png");
  await expect.poll(() => desktop.run("inspect", file).size).toBeGreaterThan(10000);
  await desktop.save();
  const xml = () => execFileSync("unzip", ["-p", file, "word/document.xml"], { encoding: "utf8" });
  expect(xml()).toContain("w:drawing");
  const item = desktop.run(
    "propose",
    file,
    "--changes",
    JSON.stringify([{ type: "replaceParagraph", paragraph: 1, value: "Updated notes" }]),
  );
  desktop.run("apply", item.id, "--save");
  expect(xml()).toContain("Updated notes");
  expect(xml()).toContain("w:drawing");
});
