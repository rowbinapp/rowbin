import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";
import { localModel } from "./model";

const sales =
  "Team,Revenue,Cost\nGrowth,18400,3200\nEnterprise,26700,5100\nMarketplace,14200,2800\nPartners,12800,3700\nEnterprise,9200,1100\n";

async function closeSavedChart(page: Page) {
  const saved = page.getByRole("dialog", { name: "Saved chart" });
  // The version can render while the inbox is refreshing and Escape is still disabled.
  await expect(saved.getByRole("button", { name: "Done", exact: true })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(saved).toHaveCount(0);
}

test("contextual charts save verified results, preview refreshed data and export offline", async ({
  page,
  desktop,
}, info) => {
  const path = desktop.file("Sales.csv", sales);
  await desktop.open(path);
  await page.keyboard.press("Meta+j");
  const actions = page.getByRole("dialog", { name: "Actions", exact: true });
  const browse = actions.getByRole("button", { name: "Chart library" });
  await expect(actions).toBeVisible();
  await expect(browse).toHaveCount(0);
  await page.getByRole("button", { name: "Create chart", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Create chart" });
  await expect(editor.getByRole("img", { name: "Revenue by Team" })).toBeVisible();
  await editor.getByLabel("Chart title").fill("Revenue by team");
  await editor.getByLabel("Aggregation").selectOption("sum");
  await editor.getByLabel("Sort order").selectOption("valueDesc");
  await editor.getByRole("button", { name: "Bar", exact: true }).click();
  await editor.getByRole("button", { name: "Data", exact: true }).click();
  await expect(editor.locator(".result-data tr").nth(1)).toContainText("35900");
  await editor.getByRole("button", { name: "Chart", exact: true }).click();
  await expect(editor.getByRole("img")).toBeVisible();
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("chart-studio.png") });
  await editor.getByRole("button", { name: "Save chart", exact: true }).click();
  const saved = page.getByRole("dialog", { name: "Saved chart" });
  await expect(saved).toContainText("Home → Chart library");
  const entry = desktop.run("chart", "list")[0];
  expect(entry.title).toBe("Revenue by team");
  expect(entry.type).toBe("bar");
  expect(desktop.run("jobs")).toEqual([]);
  expect(desktop.read(path)).toBe(sales);
  desktop.saveTo = join(desktop.home, "Report.png");
  await saved.getByRole("button", { name: "Export PNG" }).click();
  await expect(saved).toContainText("Exported");
  expect(readFileSync(desktop.saveTo).toString("ascii", 1, 4)).toBe("PNG");
  await closeSavedChart(page);
  desktop.file("Sales.csv", `${sales}Growth,40000,9000\n`);
  await page.keyboard.press("Meta+j");
  await browse.click();
  await expect(actions).toHaveCount(0);
  await page.getByRole("button", { name: /Open Revenue by team/ }).click();
  await expect(saved).toContainText("Source changed");
  await saved.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(saved.getByRole("button", { name: "Use refreshed data" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("chart-refresh.png") });
  expect(desktop.run("chart", "show", entry.id).version).toBe(1);
  await saved.getByRole("button", { name: "Keep last result" }).click();
  await expect(saved).toContainText("Source changed");
  await saved.getByRole("button", { name: "Refresh", exact: true }).click();
  await saved.getByRole("button", { name: "Use refreshed data" }).click();
  await expect(saved).toContainText("Version 2");
  expect(desktop.run("chart", "show", entry.id).data.series[0].values[0]).toBe(58400);
  await closeSavedChart(page);
  await page.getByRole("button", { name: "Home", exact: true }).click();
  const shortcut = page.getByRole("button", { name: "Chart library", exact: true });
  await shortcut.click();
  const library = page.getByRole("dialog", { name: "Chart library", exact: true });
  await page.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          document.body.dataset.copied = value;
        },
      },
    }),
  );
  await library.getByRole("button", { name: "Copy chart link" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", entry.appLink);
  await expect(library.getByRole("button", { name: "Chart link copied" })).toBeVisible();
  await library.getByRole("button", { name: "Duplicate chart" }).click();
  await expect(library.getByText("Revenue by team copy", { exact: true })).toBeVisible();
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("chart-library.png") });
  await library.getByRole("button", { name: "Delete chart" }).first().click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(library.getByRole("button", { name: "Delete chart" })).toHaveCount(1);
  await library.getByRole("button", { name: "Delete chart" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(library.getByText("Save your first chart")).toBeVisible();
  await library.getByRole("button", { name: "Close dialog" }).click();
  await expect(page.getByRole("heading", { name: "Files" })).toBeVisible();
  await expect(shortcut).toHaveCount(0);
  await page.keyboard.press("Meta+j");
  await expect(actions).toBeVisible();
  await expect(browse).toHaveCount(0);
});
test("SQL charts bind the displayed query, including when the editor text changes", async ({
  page,
  desktop,
}) => {
  const path = desktop.file("Forecast.csv", sales);
  await desktop.open(path);
  await page.getByRole("toolbar").getByText("SQL").click();
  const sql =
    "SELECT Team,SUM(Revenue-Cost) AS Margin FROM data GROUP BY Team ORDER BY Margin DESC";
  await page.getByLabel("SQL statement").fill(sql);
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator(".result-data td").first()).toHaveText("Enterprise");
  await page.getByLabel("SQL statement").fill("SELECT 0 FROM data");
  await page.getByRole("button", { name: "Create chart from results" }).click();
  const studio = page.getByRole("dialog", { name: "Create chart" });
  await expect(studio.getByRole("img")).toBeVisible();
  await expect(studio).toContainText("SQL result");
  await studio.getByRole("button", { name: "Save chart" }).click();
  await expect(page.getByRole("dialog", { name: "Saved chart" })).toBeVisible();
  const c = desktop.run("chart", "show", desktop.run("chart", "list")[0].id);
  expect(c.source.sql).toBe(sql);
  expect(c.data.series[0].values[0]).toBe(29700);
});
test("MCP charts appear in the review inbox, open from deep links and wait for acceptance", async ({
  desktop,
  page,
}, info) => {
  desktop.file("Sales.csv", sales);
  const g = await desktop.rpc<{ id: string }>({
    op: "shareSave",
    root: desktop.home,
    client: "custom",
  });
  const chart = await desktop.rpc<{ appLink: string; id: string }>({
    op: "shareCall",
    id: g.id,
    tool: "rowbin_create_chart",
    arguments: {
      source: { path: "Sales.csv" },
      spec: { type: "pie", title: "Team share", x: "Team", y: ["Revenue"], aggregation: "sum" },
    },
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const inbox = page.getByRole("button", { name: /Review inbox/ });
  await expect(inbox).toContainText("1");
  await expect(button("Chart library")).toHaveCount(0);
  await page.keyboard.press("Meta+j");
  await button("Chart library").click();
  const library = page.getByRole("dialog", { name: "Chart library" });
  await expect(library.getByText("For review")).toBeVisible();
  await library.getByRole("button", { name: "Close dialog" }).click();
  await button("Customize workspace").click();
  await page.getByRole("switch", { name: "Charts" }).click();
  await button("Save changes").click();
  await page.keyboard.press("Meta+j");
  await expect(page.getByRole("dialog", { name: "Actions" })).toBeVisible();
  await expect(button("Chart library")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await inbox.click();
  await page.getByRole("button", { name: /Review chart.*Team share/ }).click();
  const review = page.getByRole("dialog", { name: "Review chart" });
  await expect(review.getByRole("img")).toBeVisible();
  await page.screenshot({ path: info.outputPath("chart-review.png") });
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+k");
  await page.getByRole("searchbox", { name: "Search documents" }).fill(chart.appLink);
  await page.keyboard.press("Enter");
  await expect(review.getByRole("img")).toBeVisible();
  expect(desktop.run("chart", "show", chart.id).status).toBe("draft");
  await review.getByRole("button", { name: "Save chart" }).click();
  await expect(page.getByRole("dialog", { name: "Saved chart" })).toContainText(
    "Settings → Features",
  );
  expect(desktop.run("chart", "show", chart.id).status).toBe("saved");
  await button("Done").click();
  await expect(inbox).toHaveText("Review inbox");
  await button("Home").click();
  await button("Customize workspace").click();
  await page.getByRole("switch", { name: "Charts" }).click();
  await button("Save changes").click();
  await expect(button("Chart library")).toBeVisible();
});

test("project charts embed in the overview, survive reopening and preserve the reviewed result", async ({
  desktop,
  page,
}, info) => {
  desktop.file("Forecast.csv", sales);
  desktop.file("Draft.md", "Finance");
  desktop.file("Report.md", "Quarterly findings");
  const p = desktop.run("project", "create", "Accounts", "--root", desktop.home, "--wait");
  const { appLink } = desktop.run("link", "--project", p.id);
  await page.keyboard.press("Meta+k");
  await page.getByRole("searchbox", { name: "Search documents" }).fill(appLink);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible();
  await page.keyboard.press("Meta+j");
  await page.getByRole("button", { name: "Create chart" }).click();
  const studio = page.getByRole("dialog", { name: "Create chart" });
  await studio.getByLabel("Category", { exact: true }).selectOption("kind");
  await studio.getByLabel("Chart title").fill("Documents by type");
  await studio.getByRole("button", { name: "Save chart" }).click();
  await page.getByRole("button", { name: "Add to overview" }).click();
  const plot = page.getByRole("img", { name: "Documents by type" });
  await expect(plot).toBeVisible();
  await page.reload();
  await page.locator(".project-line").getByText("Accounts").click();
  await expect(plot).toBeVisible();
  await plot.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("chart-embed.png") });
  await plot.click();
  await expect(page.getByRole("dialog", { name: "Saved chart" })).toBeVisible();
  await expect(page.getByText(/Source changed/)).toHaveCount(0);
});

test("chart agents copy scoped MCP references and suggest settings with one provider request", async ({
  desktop,
  page,
}, info) => {
  const model = await localModel(() => ({
    type: "line",
    title: "Team spending",
    x: "Team",
    y: ["Cost"],
    aggregation: "sum",
    sort: "valueDesc",
  }));
  try {
    const path = desktop.file("Team.csv", sales);
    desktop.run(
      "providers",
      "set",
      "demo",
      "--url",
      model.url,
      "--model",
      "test-model",
      "--default",
    );
    await desktop.rpc({ op: "shareSave", root: desktop.home, client: "custom" });
    await page.reload();
    await desktop.open(path);
    await page.evaluate(() =>
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: (value: string) => {
            document.body.dataset.copied = value;
            return Promise.resolve();
          },
        },
      }),
    );
    await page.keyboard.press("Meta+j");
    await page.getByRole("button", { name: "Create chart" }).click();
    const chart = page.getByRole("dialog", { name: "Create chart" });
    await chart.getByRole("button", { name: "Ask agent" }).click();
    const task = page.getByRole("dialog", { name: "Ask about this chart" });
    const entry = {
      name: "By team",
      context: "table",
      action: "chart",
      instructions: "Group total spend by team",
    };
    await desktop.rpc({
      op: "setSettings",
      name: "templates",
      value: [
        entry,
        { ...entry, name: "Project chart", context: "project" },
        { ...entry, name: "Table task", action: "ask" },
      ],
    });
    const applyChartTemplate = async () => {
      await task.getByRole("button", { name: "Templates", exact: true }).click();
      await task.getByRole("button", { name: /By team/ }).waitFor();
      await expect(task.getByText("Project chart")).toHaveCount(0);
      await expect(task.getByText("Table task")).toHaveCount(0);
      await task.getByRole("button", { name: /By team/ }).click();
      await task.getByRole("button", { name: "Apply template" }).click();
      await expect(task.getByLabel("Chart instructions")).toHaveValue(entry.instructions);
    };
    await applyChartTemplate();
    await expect(task.getByRole("button", { name: /Choose model/ })).toHaveCount(0);
    await task.getByRole("button", { name: "Copy task" }).click();
    await expect(page.locator("body")).toHaveAttribute("data-copied", /rowbin_create_chart/);
    const ref = await page.locator("body").getAttribute("data-copied");
    expect(ref).toContain(entry.instructions);
    expect(ref).toContain("Team.csv");
    expect(ref).toContain("appLink");
    expect(ref).not.toContain(desktop.home);
    expect(ref).not.toContain("18400");
    expect(model.prompts).toHaveLength(0);
    await chart.getByRole("button", { name: "Ask agent" }).click();
    await task.getByRole("button", { name: "Suggest settings" }).click();
    await applyChartTemplate();
    await expect(task.getByRole("button", { name: /Choose model/ })).toContainText("test-model");
    await task.getByLabel("Chart instructions").fill("Compare total spend by team");
    await page.screenshot({ path: info.outputPath("chart-suggestion.png") });
    await task.getByRole("button", { name: "Preview suggestion" }).click();
    await expect(task).toHaveCount(0);
    await expect(chart.getByRole("img", { name: "Team spending" })).toBeVisible();
    expect(model.prompts).toHaveLength(1);
    expect(model.prompts[0]).toContain("Compare total spend by team");
    expect(model.prompts[0]).not.toContain("Growth");
    expect(model.prompts[0]).not.toContain("18400");
    expect(desktop.run("chart", "list")).toEqual([]);
    await chart.getByRole("button", { name: "Data", exact: true }).click();
    await expect(chart.locator(".result-data tr").nth(1)).toContainText("6200");
  } finally {
    model.stop();
  }
});

test("pinned range and header toggle work in the compact chart editor", async ({
  desktop,
  page,
}, info) => {
  const path = desktop.file("Orders.csv", sales);
  await desktop.open(path);
  const grid = page.getByRole("grid", { name: "CSV data" });
  await grid.getByRole("gridcell", { name: "A2" }).click();
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await page.setViewportSize({ width: 820, height: 540 });
  await page.keyboard.press("Meta+j");
  await page.getByRole("button", { name: "Create chart" }).click();
  const chart = page.getByRole("dialog", { name: "Create chart" });
  await expect(chart.getByLabel("Range in")).toHaveValue("A2:B4");
  await chart.getByLabel("First row contains headers").uncheck();
  await expect(chart).toContainText("3 input rows");
  await expect(chart.getByRole("img")).toBeVisible();
  expect(await chart.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath("chart-compact.png") });
  await chart.getByRole("button", { name: "Save chart" }).click();
  await expect(page.getByRole("dialog", { name: "Saved chart" })).toBeVisible();
  const c = desktop.run("chart", "show", desktop.run("chart", "list")[0].id);
  expect(c.source.range).toBe("A2:B4");
  expect(c.source.header).toBe(false);
  expect(c.data.series[0].values).toEqual([18400, 26700, 14200]);
});

test("Create chart honors the current register filters, persists them and returns to that view", async ({
  desktop,
  page,
}) => {
  desktop.file("June invoices.md", "June");
  desktop.file("June expenses.md", "June");
  desktop.file("July expenses.md", "July");
  desktop.file("June.csv", sales);
  const p = desktop.run("project", "create", "Expenses", "--root", desktop.home, "--wait");
  const { version } = await desktop.rpc<{ version: number }>({
    op: "project",
    action: "get",
    project: p.id,
  });
  await desktop.rpc({
    op: "project",
    action: "layout",
    project: p.id,
    version,
    views: [
      {
        id: "reports",
        name: "Monthly reports",
        filters: [{ field: "kind", op: "is", value: "md" }],
      },
    ],
  });
  const { appLink } = desktop.run("link", "--project", p.id, "--view", "reports");
  await page.keyboard.press("Meta+k");
  const query = page.getByRole("searchbox", { name: "Search documents" });
  await query.fill(appLink);
  await query.press("Enter");
  const filter = page.getByLabel("Filter records");
  await filter.fill("June");
  await expect(page.locator(".register")).toContainText("June expenses.md");
  await expect(page.locator(".register")).not.toContainText("July expenses.md");
  await page.keyboard.press("Meta+j");
  await page.getByRole("button", { name: "Create chart" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("2 input rows");
  await expect(dialog).toContainText("Monthly reports");
  await dialog.getByRole("button", { name: "Save chart" }).click();
  await expect(dialog).toContainText("Version 1");
  await closeSavedChart(page);
  await page.keyboard.press("Meta+j");
  await page.getByRole("button", { name: "Chart library", exact: true }).click();
  await expect(dialog.getByRole("button", { name: /^Open / })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(filter).toHaveValue("June");
  await page.reload();
  await page.getByRole("button", { name: "Chart library", exact: true }).click();
  await page.locator(".open-plot").first().click();
  await expect(dialog).toContainText("2 input rows");
  await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(dialog).toContainText("2 input rows");
  await dialog.getByRole("button", { name: "Keep last result" }).click();
  await dialog.getByRole("button", { name: "Open source" }).click();
  await expect(page.getByLabel("Register view")).toHaveValue("reports");
  await expect(filter).toHaveValue("June");
});
