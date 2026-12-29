import { join } from "node:path";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";

test("workspace, settings and CSV actions keyboard UI pass blocking Axe rules", async ({
  page,
  desktop,
}) => {
  await expect(page).toHaveTitle("Rowbin");
  await expect(page.getByRole("button", { name: "Rowbin", exact: true })).toBeVisible();
  await expectDesktopAccessibility(page);
  await page.getByRole("button", { name: /Settings/ }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expectDesktopAccessibility(page);
  await page.keyboard.press("Escape");
  await desktop.open(desktop.file("Example.csv", "Code,Price\nOne,10\nTwo,12\n"));
  await page.keyboard.press("Meta+j");
  const palette = page.getByRole("dialog", { name: "Actions" });
  await expect(palette.getByRole("button", { name: "Enrich table" })).toBeVisible();
  await expect(palette.getByRole("button", { name: "SQL editor" })).toBeVisible();
  await expect(palette.getByRole("button", { name: "Create chart" })).toBeVisible();
  await expectDesktopAccessibility(page);
});

test("join two open files, save results to a new CSV and reopen in a folder", async ({
  page,
  desktop,
}) => {
  const cities = desktop.file("Cities.csv", "id,City\n1,Paris\n2,Tokyo\n");
  const people = desktop.file("People.csv", "id,Name\n1,Amanda\n2,Noah\n");
  await desktop.open(cities, people);
  await page.getByRole("toolbar").getByText("SQL").click();
  await page.locator(".source-label").click();
  await page.locator(".attached").getByText("Cities.csv").click();
  await expect(page.locator(".attached")).toContainText("data2");
  await page
    .getByLabel("SQL statement")
    .fill("SELECT Name,City FROM data JOIN data2 USING(id) ORDER BY Name");
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator(".result-data td")).toHaveText(["Amanda", "Paris", "Noah", "Tokyo"]);
  desktop.saveTo = join(desktop.home, "Joined.csv");
  await page.getByLabel("Save displayed results as CSV").click();
  await expect(page.locator(".file-tab.active")).toHaveText("Joined.csv");
  expect(desktop.read(desktop.saveTo)).toContain("Noah,Tokyo");
  await page.locator(".explorer").getByText("Open folder").click();
  await expect(page.locator(".explorer-scroll section").first()).toContainText("Joined.csv");
});

test("large CSV keeps the DOM small and can edit the last row", async ({ page, desktop }) => {
  const raw = Array.from({ length: 40000 }, (_, i) => `Item ${i + 1},${i + 1}`).join("\n");
  const path = desktop.file("Stock.csv", `Name,Count\n${raw}\n`);
  await desktop.open(path);
  const grid = page.getByRole("grid", { name: "CSV data" });
  await expect(grid).toHaveAttribute("aria-rowcount", "40001");
  expect(await grid.locator("tr").count()).toBeLessThan(80);
  await grid.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const cell = grid.getByRole("gridcell", { name: "B40001" });
  await cell.dblclick();
  await grid.getByLabel("Edit cell").fill("501");
  await page.keyboard.press("Enter");
  await desktop.save();
  expect(desktop.read(path).endsWith("Item 40000,501\n")).toBe(true);
});

test("compact window can switch between the explorer and agent activity", async ({
  desktop,
  page,
}) => {
  const file = desktop.file("Sample.txt", "Text");
  await desktop.open(file);
  const toggle = page.getByLabel("Toggle file explorer");
  const assistant = page.getByRole("button", { name: "Agent Activity", exact: true });
  const explorer = page.getByLabel("File explorer", { exact: true });
  await assistant.click();
  await expect(explorer).toBeVisible();
  await page.setViewportSize({ width: 980, height: 720 });
  await expect(explorer).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(explorer).toBeVisible();
  await expect(assistant).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Meta+Shift+j");
  await expect(explorer).toBeHidden();
  await expect(page.getByRole("complementary", { name: "Agent Activity" })).toBeVisible();
  await page.setViewportSize({ width: 1380, height: 870 });
  await expect(explorer).toBeVisible();
});
