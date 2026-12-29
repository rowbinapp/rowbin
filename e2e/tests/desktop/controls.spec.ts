import { execFileSync } from "node:child_process";
import { expect, test } from "../../fixtures/desktop";

test("Excel saves merged cells, formatting, a named table and a cleared filter", async ({
  desktop,
  page,
}) => {
  const file = desktop.file("Control.xlsx");
  const values = {
    A1: "City",
    B1: "Units",
    A2: "Oslo",
    B2: "11",
    A3: "Paris",
    B3: "16",
    D6: "Quarterly units",
  };
  const proposal = desktop.run(
    "propose",
    file,
    "--changes",
    JSON.stringify(
      Object.entries(values).map(([cell, value]) => ({ type: "setCell", cell, value })),
    ),
  );
  desktop.run("apply", proposal.id, "--save");
  await desktop.open(file);
  const toolbar = page.getByRole("toolbar", { name: "Workbook tools" });
  await expect(toolbar.getByText("Table")).toBeEnabled();
  const frame = page.locator(".workbook-frame");
  const dialog = page.getByRole("dialog");
  const apply = async () => {
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  };
  const xml = (part = "xl/worksheets/sheet1.xml") =>
    execFileSync("unzip", ["-p", file, part], { encoding: "utf8" });
  await toolbar.getByText("Filter").click();
  await dialog.getByLabel("Range in").fill("A1:B3");
  await dialog.getByLabel("Contains").fill("Oslo");
  await apply();
  await desktop.save();
  expect(xml()).toContain("autoFilter");
  expect(xml()).toMatch(/<row[^>]*hidden="(1|true)"/);
  await toolbar.getByText("Filter").click();
  await dialog.getByLabel("Range in").fill("A1:B3");
  await dialog.getByLabel("Clear filter").check();
  await apply();
  await toolbar.getByText("Table").click();
  await dialog.getByLabel("Range in").fill("A1:B3");
  await dialog.getByLabel("Name").fill("CityTotals");
  await apply();
  const box = page.getByLabel("Name box");
  await box.click();
  await box.fill("D6");
  await box.press("Enter");
  await expect(page.locator(".status-bar")).toContainText("D6");
  await frame.getByRole("button", { name: "Bold", exact: true }).click();
  await box.click();
  await box.fill("D6");
  await box.press("Enter");
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  await expect(page.locator(".status-bar")).toContainText("D6:F6");
  await frame.getByRole("button", { name: "Merge all", exact: true }).click();
  await desktop.save();
  expect(xml()).toContain('ref="D6:F6"');
  expect(xml()).toContain("tablePart");
  expect(xml()).not.toMatch(/<row[^>]*hidden="(1|true)"/);
  expect(xml()).not.toContain("autoFilter");
  expect(xml("xl/tables/table1.xml")).toContain("CityTotals");
  expect(xml("xl/styles.xml")).toMatch(/<b[ />]/);
});

test("Word page layout is persisted in the section properties", async ({ desktop, page }) => {
  const word = desktop.file("Layout.docx");
  await desktop.open(word);
  const doc = page.locator(".document-frame");
  await expect(doc.locator(".paged-editor__page").first()).toBeVisible();
  await doc.getByRole("menuitem", { name: "Layout", exact: true }).click();
  await doc.getByRole("menuitem", { name: "Orientation" }).hover();
  await doc.getByRole("menuitemradio", { name: "Landscape" }).click();
  await desktop.save();
  const xml = execFileSync("unzip", ["-p", word, "word/document.xml"], { encoding: "utf8" });
  expect(xml).toMatch(/<w:pgSz[^>]*w:orient="landscape"/);
});
