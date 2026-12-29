import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";

test("paged dataset exploration, statistics, full exports and charts share one filter", async ({
  desktop,
  page,
}, info) => {
  const path = join(desktop.home, "Orders.parquet");
  copyFileSync(resolve("desktop/tests/fixtures/Orders.parquet"), path);
  const before = readFileSync(path);
  await desktop.open(path);
  const data = page.getByRole("table", { name: "Dataset rows" });
  await expect(data.locator("tbody tr")).toHaveCount(80);
  await expect(data.locator("tbody tr").first()).toContainText("00001");
  await expect(page.getByText("DuckDB · Read-only")).toBeVisible();
  await expect(page.getByRole("button", { name: "Version history" })).toHaveCount(0);
  await page.getByRole("button", { name: "Next rows" }).click();
  await expect(data.locator("tbody tr").first()).toContainText("00081");
  await page.getByLabel("Filter dataset rows").fill("north");
  await expect(page.getByText("3,012 of 12,048 rows")).toBeVisible();
  await page.getByRole("button", { name: "Sort by Units" }).click();
  await expect(data.getByRole("columnheader").filter({ hasText: "Units" })).toHaveAttribute(
    "aria-sort",
    "ascending",
  );
  await page.getByRole("button", { name: "Sort by Units" }).click();
  await expect(data.locator("tbody tr").first().locator("td").nth(3)).toHaveText("58");
  await page.getByRole("button", { name: "Statistics for Revenue" }).click();
  const stats = page.getByRole("region", { name: "Column statistics" });
  await expect(stats).toContainText("603");
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("dataset.png") });
  await page.locator(".dataset-view").screenshot({
    path: info.outputPath("dataset-view.png"),
    scale: "css",
  });
  desktop.saveTo = join(desktop.home, "North.csv");
  await page.getByRole("button", { name: "Export CSV" }).click();
  await expect.poll(() => existsSync(desktop.saveTo)).toBeTruthy();
  const rows = desktop.read(desktop.saveTo).trimEnd().split("\n");
  expect(rows.length).toBe(3013);
  expect(rows[0]).toBe("Order ID,Region,Channel,Units,Revenue,Order date");
  expect(rows[1]).toContain(",North,");
  expect(rows[1].split(",")[3]).toBe("58");
  await page.getByRole("button", { name: "Create chart", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Create chart" });
  await expect(editor.getByRole("img")).toBeVisible();
  await expect(editor).toContainText("Rows matching");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "SQL", exact: true }).click();
  const sql = page.getByLabel("SQL statement");
  await expect(sql).toHaveValue(/north/);
  await sql.fill('SELECT "Order ID", Units FROM data ORDER BY _row');
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.getByText("1,000 rows · limited")).toBeVisible();
  desktop.saveTo = join(desktop.home, "All.csv");
  await page.getByRole("button", { name: "Export all rows" }).click();
  await expect.poll(() => existsSync(desktop.saveTo)).toBeTruthy();
  expect(desktop.read(desktop.saveTo).trimEnd().split("\n")).toHaveLength(12049);
  expect(readFileSync(path)).toEqual(before);
});

test("a CSV exceeding the grid limit opens without editor controls", async ({ desktop, page }) => {
  const file = desktop.file("Archive.csv", `a,b,c,d,e\n${"a,1,2,3,4\n".repeat(800000)}`);
  await desktop.open(file);
  await expect(page.getByText("800,000 rows")).toBeVisible({ timeout: 30000 });
  await expect(page.getByLabel("CSV tools")).toHaveCount(0);
  await page.keyboard.press("Meta+j");
  await expect(page.getByRole("button", { name: "Enrich table" })).toHaveCount(0);
  await expect(page.getByRole("dialog").getByText("Create chart")).toBeVisible();
});
