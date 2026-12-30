import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";

const fixture = resolve("./desktop/tests/fixtures/reader.pdf");

test("PDF reader, selection, scanned search, navigation and searchable export", async ({
  page,
  desktop,
}, info) => {
  desktop.run("ocr-packs", "default", "eng,rus");
  await page.reload();
  const file = join(desktop.home, "Report.pdf");
  copyFileSync(fixture, file);
  await desktop.open(file);
  const reader = page.locator(".pdf-reader");
  const tools = page.getByRole("toolbar", { name: "PDF tools" });
  const number = reader.getByLabel("Page number");
  const pageOne = reader.locator('[data-page="1"]');
  await expect(page.locator(".status-item")).toHaveText("Read-only");
  await expect(pageOne.getByRole("img")).toBeVisible();
  await expect(reader.locator(".pdf-status")).toContainText("Embedded text");
  await expect(pageOne.locator(".pdf-text-layer")).toContainText("Quarterly report");
  await expect(reader.getByRole("button", { name: "Go to page 2" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("pdf-open.png") });
  const measure = async () => {
    const word = await pageOne.locator(".pdf-text-layer span").first().boundingBox();
    const paper = await pageOne.getByRole("img").boundingBox();
    if (!word || !paper) throw Error("Missing document geometry");
    return [(word.x - paper.x) / paper.width, (word.y - paper.y) / paper.height];
  };
  const [x, y] = await measure();
  expect(x).toBeCloseTo(0.082, 2);
  expect(y).toBeCloseTo(0.09, 2);
  await tools.getByLabel("Zoom in").click();
  await expect.poll(async () => (await measure())[0]).toBeCloseTo(x, 2);
  await tools.getByLabel("Rotate view").click();
  await expect.poll(async () => (await measure())[1]).toBeCloseTo(x, 2);
  for (let i = 0; i < 3; i++) await tools.getByLabel("Rotate view").click();
  await tools.getByLabel("Fit width").click();
  const word = pageOne.locator(".pdf-text-layer span").first();
  await word.dblclick();
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString().trim()))
    .toBe("Quarterly");
  await tools.getByLabel("Next page").click();
  await expect(number).toHaveValue("2");
  await expect(reader.locator(".pdf-status")).toContainText("confidence");
  await expect(reader.locator('[data-page="2"] .pdf-text-layer')).toContainText("Москва");
  await tools.getByLabel("Find in PDF").click();
  const search = reader.getByLabel("Search PDF text");
  await search.fill("Rotated shipment");
  await search.press("Enter");
  await expect(reader.getByText("1 of 1 pages")).toBeVisible({ timeout: 24000 });
  await expect(number).toHaveValue("4");
  await expect(reader.locator("[data-match]")).toHaveCount(2);
  await expect(reader.getByRole("img", { name: "PDF page 4" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("pdf-search.png") });
  await reader.getByLabel("Close PDF search").click();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  desktop.saveTo = join(desktop.home, "Searchable.pdf");
  await page.getByRole("button", { name: "Choose location…" }).click();
  await expect(reader.getByText(/Exported to/)).toBeVisible({ timeout: 18000 });
  expect(existsSync(desktop.saveTo)).toBe(true);
  expect(desktop.run("inspect", desktop.saveTo, "--range", "2").sections[0].method).toBe(
    "embedded",
  );
  expect(readFileSync(file)).toEqual(readFileSync(fixture));
});

test("PDF recognition settings, page restrictions and local SQL", async ({
  page,
  desktop,
}, info) => {
  desktop.run("ocr-packs", "default", "eng,rus");
  await page.reload();
  const file = join(desktop.home, "Review.pdf");
  copyFileSync(fixture, file);
  await desktop.open(file);
  const reader = page.locator(".pdf-reader");
  await reader.getByRole("button", { name: "OCR", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("group", { name: "Offline languages" }).getByRole("checkbox"),
  ).toHaveCount(8);
  await dialog.getByLabel("French").check();
  await dialog.getByRole("button", { name: "Save languages" }).click();
  await expect(reader.getByTitle("OCR languages")).toHaveText("eng + rus + fra");
  await reader.getByLabel("Choose page range").click();
  await dialog.getByLabel("Pages", { exact: true }).fill("2:3");
  await dialog.getByRole("button", { name: "Pin pages" }).click();
  const agent = dialog;
  await agent.getByRole("button", { name: "Actions", exact: true }).click();
  await agent.getByRole("button", { name: "SQL editor" }).click();
  await expect(agent.locator(".pick-range")).toContainText("2:3");
  await agent.locator("textarea").fill("SELECT _row,method FROM data");
  await agent.getByRole("button", { name: "Run", exact: true }).click();
  await expect(agent.getByText("mixed", { exact: true })).toBeVisible({ timeout: 18000 });
  await expect(agent.getByText("embedded", { exact: true })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("pdf-sql.png") });
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+j");
  await dialog.getByRole("button", { name: "OCR", exact: true }).click();
  await expect(dialog.getByLabel("Pages", { exact: true })).toHaveValue("2:3");
  await page.keyboard.press("Escape");
  await reader.getByLabel("Choose page range").click();
  await dialog.getByRole("button", { name: "Clear pin" }).click();
  await expect(reader.getByLabel("Choose page range")).toHaveAttribute("aria-pressed", "false");
});

test("pinning a scanned word keeps its page number and excludes nearby text", async ({
  page,
  desktop,
}) => {
  desktop.run("ocr-packs", "default", "eng,rus");
  await page.reload();
  const file = join(desktop.home, "Invoice.pdf");
  copyFileSync(fixture, file);
  await desktop.open(file);
  const reader = page.locator(".pdf-reader");
  await reader.getByLabel("Go to page 2").click();
  const text = reader.locator('[data-page="2"] .pdf-text-layer');
  await expect(text).toContainText("Москва");
  await text.locator("span").filter({ hasText: "Москва" }).first().dblclick();
  await page.keyboard.press("Meta+j");
  const agent = page.getByRole("dialog");
  await agent.getByRole("button", { name: "SQL editor" }).click();
  const pin = agent.locator(".pick-range");
  await expect(pin).toContainText("6 characters");
  await expect(pin).toHaveAttribute("aria-pressed", "true");
  await agent.locator("textarea").fill("SELECT _row, content, method FROM data");
  await agent.getByRole("button", { name: "Run", exact: true }).click();
  await expect(agent.locator(".query-result td")).toHaveText(["2", "Москва", "excerpt"]);
});

test("OCR cache controls, completion in Activity, and PDF accessibility", async ({
  page,
  desktop,
}) => {
  const file = join(desktop.home, "Inbox.pdf");
  copyFileSync(fixture, file);
  await desktop.open(file);
  const reader = page.locator(".pdf-reader");
  const ocr = reader.getByRole("button", { name: "OCR", exact: true });
  const dialog = page.getByRole("dialog");
  await expect(reader.locator(".pdf-status")).toContainText("Embedded text");
  await expectDesktopAccessibility(page);
  await page.keyboard.press("Meta+j");
  await dialog.getByRole("button", { name: "OCR", exact: true }).click();
  await expectDesktopAccessibility(page);
  await dialog.getByRole("button", { name: /Clear this document/ }).click();
  await dialog.getByRole("button", { name: "Clear cache", exact: true }).click();
  await expect(reader.getByText("Recognition paused")).toBeVisible();
  await reader.getByRole("button", { name: "Resume" }).click();
  await expect(reader.locator(".pdf-status")).toContainText("Embedded text");
  await ocr.click();
  await dialog.getByLabel("Pages", { exact: true }).fill("3:2");
  await expect(dialog.getByRole("alert")).toBeVisible();
  const run = dialog.getByRole("button", { name: "Recognize", exact: true });
  await expect(run).toBeDisabled();
  await dialog.getByLabel("Pages", { exact: true }).fill("2:3");
  await run.click();
  await expect(reader.getByText("Read 2 pages · 2 with OCR")).toBeVisible({ timeout: 20000 });
  await page.getByRole("button", { name: "Agent Activity", exact: true }).click();
  await page.locator(".job-item").filter({ hasText: "Recognize text" }).first().click();
  await expect(page.locator(".pdf-summary")).toContainText("2 pages read · 2 with OCR");
});

test("Settings OCR languages catalog search, offline import, shared defaults and accessibility", async ({
  page,
  desktop,
}) => {
  await page.getByRole("button", { name: /Settings/ }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "OCR languages" }).click();
  await expect(
    settings.getByRole("group", { name: "Offline languages" }).getByRole("checkbox"),
  ).toHaveCount(8);

  // Search catalog by English name, native name, and script.
  const search = settings.getByLabel("Search OCR languages");
  await search.fill("Ελληνικά");
  await expect(settings.locator(".ocr-catalog-item")).toContainText(["Greek"]);
  await search.fill("日本語");
  await expect(settings.locator(".ocr-catalog-item")).toContainText(["Japanese"]);
  await search.fill("");

  // Import a local .traineddata file offline, save as workspace default, and verify persistence.
  const localPack = join(desktop.home, "tst.traineddata");
  copyFileSync(resolve("./target/pdf-runtime/Resources/tessdata/deu.traineddata"), localPack);
  desktop.traineddataPath = localPack;
  await settings.getByRole("button", { name: /Import local .traineddata file/ }).click();
  await settings.getByRole("button", { name: "Choose .traineddata file" }).click();
  await expect(settings.getByLabel("Language code")).toHaveValue("tst");
  await settings.getByLabel("Display name").fill("Custom German");
  await settings.getByRole("button", { name: "Import", exact: true }).click();
  await expect(
    settings
      .getByRole("group", { name: "Offline languages" })
      .getByRole("checkbox", { name: "Custom German" }),
  ).toBeChecked();
  await settings.getByRole("button", { name: "Save defaults" }).click();
  await expect(settings).toContainText("Saved default OCR languages");
  await expectDesktopAccessibility(page);
  await page.keyboard.press("Escape");

  // Reloading preserves the shared default across PDF Reader and New Project modal.
  await page.reload();
  const file = join(desktop.home, "Check.pdf");
  copyFileSync(fixture, file);
  await desktop.open(file);
  await expect(page.locator(".pdf-reader").getByTitle("OCR languages")).toContainText("tst");

  // Remove the imported pack in Settings -> OCR languages and verify clean fallback.
  await page.getByRole("button", { name: /Settings/ }).click();
  await settings.getByRole("button", { name: "OCR languages" }).click();
  await settings.getByRole("button", { name: "Remove Custom German pack" }).click();
  await expect(
    settings.getByRole("group", { name: "Offline languages" }).getByRole("checkbox"),
  ).toHaveCount(8);
});
