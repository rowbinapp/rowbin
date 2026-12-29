import { copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";

test("inspect the exact quarter from chart data and jump to February", async ({
  page,
  desktop,
}) => {
  const path = join(desktop.home, "Sales.csv");
  copyFileSync(resolve("desktop/examples/Sales.csv"), path);
  const chart = desktop.run(
    "chart",
    "create",
    "--file",
    path,
    "--x",
    "Quarter",
    "--y",
    "Revenue",
    "--aggregation",
    "sum",
  );
  await page.keyboard.press("Meta+k");
  const query = page.getByRole("searchbox", { name: "Search documents" });
  await query.fill(chart.appLink);
  await query.press("Enter");
  const editor = page.getByRole("dialog", { name: "Saved chart" });
  const report = page.getByRole("dialog", { name: "Show calculation" });
  await editor.getByRole("button", { name: /Show calculation for Q2/ }).click();
  await expect(report.getByLabel("Calculation category")).toHaveValue("Q2");
  await expect(report).toContainText("Apr");
  await expectDesktopAccessibility(page);
  await page.keyboard.press("Escape");
  await editor.getByRole("button", { name: "Data", exact: true }).click();
  await editor.getByRole("button", { name: "62750" }).click();
  await expect(report.locator(".calc-entry")).toHaveCount(3);
  await expect(report).toContainText("Feb");
  await report.getByRole("button", { name: /Feb/ }).click();
  await expect(page.locator(".status-bar")).toContainText("B3");
});

test("inspect all matching dataset rows and focus the original revenue cell", async ({
  page,
  desktop,
}) => {
  const path = join(desktop.home, "Orders.parquet");
  copyFileSync(resolve("desktop/tests/fixtures/Orders.parquet"), path);
  await desktop.open(path);
  await page.getByLabel("Filter dataset rows").fill("North");
  await expect(page.getByText("3,012 of 12,048 rows")).toBeVisible();
  await page.getByRole("button", { name: "Statistics for Revenue" }).click();
  await page
    .locator(".dataset-summary")
    .getByText("Sum", { exact: true })
    .locator("..")
    .getByRole("button")
    .click();
  const report = page.getByRole("dialog", { name: "Show calculation" });
  await expect(report).toContainText("2,409 of 3,012 rows included");
  await report.getByRole("button", { name: /Needs review/ }).click();
  await report
    .getByRole("button", { name: /Row 1 Missing value/ })
    .first()
    .click();
  await expect(page.locator(".dataset-hit")).toHaveText("NULL");
});

test("review the pending 225 from the assigned report and restore live totals", async ({
  page,
  desktop,
}, info) => {
  for (const file of ["Cedar.txt", "Harbor.md", "Linden.txt", "Willow.md", "Teams.csv"])
    copyFileSync(resolve("desktop/examples/Invoices", file), join(desktop.home, file));
  const { id, version } = desktop.run(
    "project",
    "create",
    "Spending",
    "--root",
    desktop.home,
    "--wait",
  );
  const run = (cmd: string, ...args: string[]) => desktop.run("project", cmd, id, ...args);
  const file = run("records", "--kind", "csv").items[0].id;
  const fields = [
    {
      id: "team",
      type: "link",
      label: "Team",
      lookup: { field: "document", file, key: "Document", display: "Team" },
    },
    { id: "total", type: "currency", label: "Total", currencyCode: "USD" },
  ];
  const views = [
    {
      id: "assigned",
      name: "Assigned",
      filters: [
        { field: "document", op: "not", value: "Teams.csv" },
        { field: "team", op: "filled" },
      ],
    },
  ];
  run("layout", JSON.stringify({ fields, views }), "--version", String(version));
  const rows = run("records");
  const entries = rows.items
    .filter((r: { reference: boolean }) => !r.reference)
    .map((r: { id: string; revision: string }) => ({ file: r.id, revision: r.revision }));
  run("review", "accept", JSON.stringify(entries), "--epoch", String(rows.epoch));
  for (const [i, r] of entries.entries())
    run("manual", r.file, "total", r.revision, String(225 + 150 * i));
  desktop.file(
    "Teams.csv",
    desktop.read(join(desktop.home, "Teams.csv")).replace("Operations", "Marketing"),
  );
  run("index", "--wait");
  await page.reload();
  await page.locator(".project-line").getByText("Spending").click();
  await page.getByLabel("Project pages").getByText("Register").click();
  await page.getByLabel("Register view").selectOption("assigned");
  const sum = page.locator(".register-sums").getByRole("button", { name: /Total/ });
  await expect(sum).toContainText("1,575");
  await expect(page.locator(".register-sums")).toContainText("3 of 4");
  await expect(page.locator(".register-sums")).toContainText("225.00 awaiting review");
  await sum.click();
  const report = page.getByRole("dialog", { name: "Show calculation" });
  await report.getByRole("button", { name: /225.*awaiting review/ }).click();
  await expect(report).toContainText("Operations → Marketing");
  await expect(report).toContainText("Teams.csv · B2");
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("calculation.png") });
  await report.getByRole("button", { name: /Cedar.txt/ }).click();
  await expect(page.locator(".evidence-meta")).toContainText("B2");
  await page.getByRole("dialog").getByRole("button", { name: "Accept", exact: true }).click();
  await expect(sum).toContainText("1,800");
  await page.keyboard.press("Escape");
});
