import { execFileSync } from "node:child_process";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "../../fixtures/desktop";

test("Markdown outline, editing, tab changes, recovery and disk conflict", async ({
  desktop,
  page,
}) => {
  const note = desktop.file("Brief.md", "\uFEFF# Launch\r\n\r\nNew plans\r\n");
  const text = desktop.file("Terms.txt", "Record");
  await desktop.open(note);
  const source = page.getByLabel("Markdown source");
  await expect(page.locator(".md-preview h1")).toHaveText("Launch");
  await page.getByRole("button", { name: "Outline", exact: true }).click();
  await page.getByRole("navigation", { name: "Outline" }).getByText("Launch").click();
  await page.keyboard.insertText("Hello ");
  await expect(source).toContainText("Hello # Launch");
  await desktop.open(text);
  await expect(page.getByLabel("Plain text")).toContainText("Record");
  await expect.poll(() => desktop.run("inspect", note).dirty).toBe(true);
  expect(desktop.read(note)).toBe("\uFEFF# Launch\r\n\r\nNew plans\r\n");
  await page.reload();
  await desktop.open(note);
  await expect(source).toContainText("Hello # Launch");
  writeFileSync(note, "Outside");
  await expect(page.locator(".conflict")).toContainText("original changed");
  desktop.saveTo = join(desktop.home, "Recovered.md");
  await page.locator(".conflict").getByText("Save As").click();
  await expect(page.locator(".file-tab.active")).toContainText("Recovered.md");
  expect(desktop.read(note)).toBe("Outside");
  expect(desktop.read(desktop.saveTo)).toBe("\uFEFFHello # Launch\r\n\r\nNew plans\r\n");
});

test("CSV filters, sorts, edits, undo and SQL over an unsaved draft", async ({ desktop, page }) => {
  const original = 'Name;Seats\r\n"Cloud; Office";10\r\nStudio;2\r\n';
  const file = desktop.file("Orders.csv", original);
  await desktop.open(file);
  const cell = page.getByRole("gridcell", { name: "B2", exact: true });
  await expect(cell).toHaveText("10");
  await cell.dblclick();
  await page.getByLabel("Edit cell").fill("35");
  await page.keyboard.press("Enter");
  await expect(cell).toHaveText("35");
  await page.getByLabel("Filter rows").fill("studio");
  await expect(cell).toHaveCount(0);
  await page.getByLabel("Filter rows").fill("");
  await cell.click();
  await page.getByRole("button", { name: "Sort B ascending" }).click();
  await expect(cell).toHaveText("2");
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(cell).toHaveText("35");
  await page.getByRole("toolbar").getByRole("button", { name: "SQL" }).click();
  const scope = page.locator(".pick-range");
  if ((await scope.getAttribute("aria-pressed")) === "true") await scope.click();
  await page.getByLabel("SQL statement").fill('select sum("Seats") AS total from data');
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator(".result-data td")).toHaveText("37");
  await page.keyboard.press("Escape");
  expect(desktop.read(file)).toBe(original);
  await desktop.save();
  expect(desktop.read(file)).toBe(original.replace(";10", ";35"));
});

test("Word input is saved by Rust and reopens with paragraph content", async ({
  desktop,
  page,
}) => {
  const file = desktop.file("Outline.docx");
  await desktop.open(file);
  const canvas = page.locator(".document-frame .paged-editor__page").first();
  await expect(canvas).toBeVisible();
  await canvas.click({ position: { x: 116, y: 112 } });
  await page.keyboard.type("Report for March");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Net revenue");
  await expect(page.locator(".close-tab.changed")).toBeVisible();
  await desktop.save();
  const data = desktop.run("inspect", file);
  expect(data.dirty).toBe(false);
  expect(data.sections.map((s: { text: string }) => s.text)).toEqual([
    "Report for March",
    "Net revenue",
  ]);
  await page.reload();
  await desktop.open(file);
  await expect(canvas).toBeVisible();
  await expect(page.getByText("Net revenue", { exact: true }).first()).toBeAttached();
});

test("Workbook formulas, frozen row, filters, multi-sheet and native charts", async ({
  page,
  desktop,
}) => {
  const file = desktop.file("Quarter.xlsx");
  const values = { A1: "Month", B1: "Sales", A2: "Jan", B2: "140", A3: "Feb", B3: "230" };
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
  const action = async (name: string, fields: Record<string, string> = {}) => {
    await toolbar.getByRole("button", { name, exact: true }).click();
    const dialog = page.getByRole("dialog");
    for (const [label, value] of Object.entries(fields)) await dialog.getByLabel(label).fill(value);
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  };
  await action("Sort", { "Range in": "A1:B3" });
  await action("Freeze panes");
  await action("Filter", { "Range in": "A1:B3", Contains: "Feb" });
  await action("Filter", { "Range in": "A1:B3", Contains: "" });
  await toolbar.getByRole("button", { name: "Chart", exact: true }).click();
  const chart = page.getByRole("dialog", { name: "Create chart" });
  await chart.getByLabel("Range in").fill("A1:B3");
  await chart.getByLabel("Chart title").fill("Revenue");
  await chart.getByRole("button", { name: "Insert into workbook" }).click();
  await expect(chart).toHaveCount(0);
  expect(desktop.run("chart", "list")).toHaveLength(0);
  await expect(page.locator(".workbook-frame canvas").first()).toBeVisible();
  const nameBox = page.getByLabel("Name box");
  await nameBox.click();
  await nameBox.fill("C2");
  await nameBox.press("Enter");
  await expect(page.locator(".status-bar")).toContainText("C2");
  const formula = page.getByPlaceholder("Enter a value or formula");
  await formula.fill("=SUM(B2:B3)");
  await formula.press("Enter");
  await action("Add sheet", { Name: "Notes" });
  await desktop.save();
  const data = desktop.run("inspect", file);
  expect(data.dirty).toBe(false);
  expect(data.sheets).toEqual(["Sheet1", "Notes"]);
  expect(data.rows[1].cells).toEqual(["Feb", "230", "370"]);
  expect(data.formulas[0].cell).toEqual("C2");
  const xml = execFileSync("unzip", ["-p", file, "xl/worksheets/sheet1.xml"], { encoding: "utf8" });
  expect(xml).toContain("autoFilter");
  expect(xml).toContain("frozen");
  expect(
    execFileSync("unzip", ["-p", file, "xl/charts/chart1.xml"], { encoding: "utf8" }),
  ).toContain("Revenue");
});

test("CSV recovers an unfinished edit, supports Escape and keeps the original on disk", async ({
  desktop,
  page,
}) => {
  const original = "Item,Amount\nCoffee,12\n";
  const path = desktop.file("Unsaved.csv", original);
  await desktop.open(path);
  const b2 = page.getByRole("gridcell", { name: "B2", exact: true });
  await b2.dblclick();
  const field = page.getByLabel("Edit cell");
  await field.fill("201");
  await expect.poll(() => desktop.run("inspect", path).rows[1].cells[1]).toBe("201");
  await field.press("Escape");
  await expect(b2).toHaveText("12");
  await expect.poll(() => desktop.run("inspect", path).dirty).toBe(false);
  await b2.dblclick();
  await field.fill("19");
  await field.press("Meta+w");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Keep draft" }).click();
  await expect(dialog).not.toBeVisible();
  await desktop.open(path);
  await expect(b2).toHaveText("19");
  expect(desktop.read(path)).toBe(original);
});

test("a CLI edit followed by a desktop edit retains an Excel pivot, cache, merge and custom part", async ({
  desktop,
  page,
}) => {
  const file = join(desktop.home, "Budget.xlsx");
  execFileSync("bun", ["./desktop/tests/fixtures/pivot.ts", file]);
  const xml = (name: string) => execFileSync("unzip", ["-p", file, name], { encoding: "utf8" });
  const originals = [
    "xl/pivotTables/pivotTable1.xml",
    "xl/pivotCache/pivotCacheDefinition1.xml",
    "xl/pivotCache/pivotCacheRecords1.xml",
    "xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels",
    "xl/pivotTables/_rels/pivotTable1.xml.rels",
    "customXml/item1.xml",
  ].map((key) => [key, xml(key)]);
  function preserved() {
    for (const [key, before] of originals) expect(xml(key)).toBe(before);
    expect(xml("xl/worksheets/_rels/sheet1.xml.rels")).toContain("pivotTable1.xml");
    expect(xml("xl/_rels/workbook.xml.rels")).toContain("pivotCacheDefinition1.xml");
    expect(xml("xl/workbook.xml")).toContain("pivotCache");
    expect(xml("xl/worksheets/sheet1.xml")).toContain("D5:E5");
  }
  const item = desktop.run(
    "propose",
    file,
    "--changes",
    JSON.stringify([{ type: "setCell", cell: "A7", value: "Budget" }]),
  );
  desktop.run("apply", item.id, "--save");
  preserved();
  await desktop.open(file);
  const box = page.getByLabel("Name box");
  await box.click();
  await box.fill("B7");
  await box.press("Enter");
  await expect(page.locator(".status-bar")).toContainText("B7");
  const formula = page.getByPlaceholder("Enter a value or formula");
  await formula.fill("=B2+B3");
  await formula.press("Enter");
  await expect(page.locator(".close-tab.changed")).toBeVisible();
  await desktop.save();
  expect(desktop.run("inspect", file).rows[6].cells.slice(0, 2)).toEqual(["Budget", "30"]);
  preserved();
});

test("deleted file before the first debounce survives reload and Save As", async ({
  desktop,
  page,
}) => {
  const note = desktop.file("Draft.txt", "Brief");
  await desktop.open(note);
  const source = page.getByLabel("Plain text");
  await expect(source).toContainText("Brief");
  await source.focus();
  await page.keyboard.insertText("New ");
  unlinkSync(note);
  await expect(page.locator(".conflict")).toContainText("original changed");
  await page.locator(".conflict").getByText("Reload").click();
  await page.getByRole("dialog").getByRole("button", { name: "Reload", exact: true }).click();
  await expect(page.locator(".toast")).toContainText("File does not exist");
  expect(desktop.run("drafts")).toHaveLength(1);
  await page.reload();
  await desktop.open(note);
  await expect(source).toContainText("New Brief");
  desktop.saveTo = join(desktop.home, "Recovered.txt");
  await page.locator(".conflict").getByText("Save As").click();
  await expect(page.locator(".file-tab.active")).toContainText("Recovered.txt");
  expect(desktop.read(desktop.saveTo)).toBe("New Brief");
  expect(desktop.run("drafts")).toHaveLength(0);
});
