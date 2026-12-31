import { copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";
import { localModel } from "./model";

test.use({ firstRun: true });

test("choose a format, customize recommendations, cancel and restore them", async ({
  page,
  desktop,
}, info) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const tool = (name: string) => page.getByRole("switch", { name });
  await page.setViewportSize({ width: 1440, height: 920 });
  await expectDesktopAccessibility(page);
  await page.getByText("Invoices & bookkeeping", { exact: true }).click();
  await expect(tool("Invoice starter")).toBeChecked();
  await expect(tool("Charts")).toBeChecked();
  await expect(page.getByRole("button", { name: /chart/i })).toHaveCount(0);
  await expect(tool("SQL editor")).not.toBeChecked();
  await page.screenshot({ path: info.outputPath("onboarding.png"), animations: "disabled" });
  await page.getByRole("radio", { name: "Invoices & bookkeeping" }).press("ArrowUp");
  await expect(page.getByRole("radio", { name: "Documents" })).toBeChecked();
  await expect(page.getByRole("switch", { checked: true })).toHaveCount(0);
  await tool("Invoice starter").click();
  await expect(tool("Register tools")).toBeChecked();
  await tool("Register tools").click();
  await expect(tool("Invoice starter")).not.toBeChecked();
  await expect(page.getByText(/needs register tools/)).toBeVisible();
  await button("Continue").click();
  await button("Skip for now").click();
  await expect(button("Customize workspace")).toBeVisible();
  await expect(page.locator(".welcome-row .primary")).toContainText("Search documents");
  await expect(page.locator(".new-types button")).toHaveCount(3);
  await page.keyboard.press("Meta+n");
  await expect(page.getByRole("dialog").locator(".new-types button")).toHaveCount(3);
  await page.keyboard.press("Escape");
  await button("Customize workspace").click();
  const format = page.getByRole("combobox", { name: "Work format" });
  await format.selectOption("analysis");
  await expect(tool("SQL editor")).toBeChecked();
  await expect(tool("Invoice starter")).not.toBeChecked();
  await button("Cancel").click();
  await page.reload();
  await expect(page.locator(".welcome-row .primary")).toContainText("Search documents");
  await desktop.open(desktop.file("Sales.csv", "Name,Sales\nMay,315\n"));
  await expect(page.getByRole("grid", { name: "CSV data" })).toBeVisible();
  await expect(button("SQL")).toHaveCount(0);
  await expect(button("Chart")).toHaveCount(0);
  await page.keyboard.press("Meta+j");
  await expect(button("Enrich table")).toBeVisible();
  await expect(button("Create chart")).toHaveCount(0);
  await expect(button("SQL editor")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+,");
  await button("Features").click();
  await expect(format).toHaveValue("documents");
  await tool("Charts").click();
  await button("Restore recommended").click();
  await expect(tool("Charts")).not.toBeChecked();
  await format.selectOption("coordination");
  await expect(page.getByRole("switch", { checked: true })).toHaveCount(2);
  await tool("Charts").click();
  await tool("SQL editor").click();
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("features.png"), animations: "disabled" });
  await button("Save changes").click();
  await expect(button("Charts")).toHaveCount(0);
  await expect(button("SQL")).toBeVisible();
  await expect(button("Chart")).toBeVisible();
  await page.reload();
  await expect(page.locator(".welcome-row .primary")).toHaveText("New project");
  await expect(button("Chart library")).toHaveCount(0);
  await expect(page.locator(".new-types button")).toHaveCount(5);
  await button("Customize workspace").click();
  await expect(format).toHaveValue("coordination");
  await expect(tool("Charts")).toBeChecked();
  await expect(tool("SQL editor")).toBeChecked();
});

test("compact Home permits opening a file first and skipping setup persists General", async ({
  desktop,
  page,
}, info) => {
  await page.setViewportSize({ width: 820, height: 540 });
  await page.getByText("Documents", { exact: true }).click();
  await expect(page.getByRole("switch", { name: "SQL editor" })).toBeInViewport();
  await expect(page.getByRole("button", { name: "Continue" })).toBeInViewport();
  await page.screenshot({ path: info.outputPath("compact.png"), animations: "disabled" });
  await expectDesktopAccessibility(page);
  await desktop.open(desktop.file("Readme.txt", "Example"));
  await page.getByRole("button", { name: "Home", exact: true }).click();
  await page.getByRole("button", { name: "Skip setup" }).click();
  await expect(page.getByRole("heading", { name: "Workspace", exact: true })).toBeVisible();
  await page.reload();
  await expect(page.locator(".welcome-row .primary")).toContainText("Open file");
  await expect(page.getByRole("button", { name: "New invoice register" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /chart/i })).toHaveCount(0);
  expect(desktop.run("settings").workspaceFeatures.format).toBe("general");
  await page.getByRole("button", { name: "New project", exact: true }).click();
  const starter = page.getByLabel("Project starter");
  await expect(starter).toHaveValue("blank");
  await starter.selectOption({ label: "Invoice register" });
  await page.getByRole("button", { name: "Choose folder" }).click();
  await page.getByLabel("Project name").fill("Invoices");
  await page.getByRole("dialog").getByRole("button", { name: "Create project" }).click();
  await expect(page.getByLabel("Project pages").getByText("Register")).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("Home shows saved charts beside the primary action only in chart-enabled workspaces", async ({
  page,
  desktop,
}, info) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const nav = page.getByRole("navigation", { name: "Workspace navigation" });
  const header = page.locator(".welcome-row");
  await page.getByText("Data analysis", { exact: true }).click();
  await button("Continue").click();
  await button("Skip for now").click();
  await expect(header.locator(".primary")).toContainText("Open a table");
  await expect(page.getByRole("button", { name: /chart/i })).toHaveCount(0);
  const path = desktop.file("Orders.csv", "Item,Amount\nTape,2\nGlue,4\n");
  desktop.run("chart", "create", "--file", path, "--x", "Item", "--y", "Amount");
  await expect(header.getByRole("button", { name: "Chart library" })).toBeVisible();
  await expect(nav.getByRole("button", { name: /chart|invoice/i })).toHaveCount(0);
  await expect(button("Review inbox")).toBeVisible();
  await page.screenshot({ path: info.outputPath("analysis-home.png") });
  await expectDesktopAccessibility(page);
  await page.keyboard.press("Meta+j");
  const menu = page.getByRole("toolbar", { name: "Available actions" });
  await expect(menu.getByRole("button", { name: "Open file" })).toBeFocused();
  await page.keyboard.press("End");
  await expect(menu.getByRole("button", { name: "Chart library" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Chart library" })).toContainText("Amount by Item");
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 820, height: 540 });
  await button("Customize workspace").click();
  await page.getByLabel("Work format").selectOption("invoices");
  await button("Save changes").click();
  await expect(button("New invoice register")).toBeInViewport();
  await expect(button("Chart library")).toBeInViewport();
  await expect(nav.getByRole("button", { name: /chart|invoice/i })).toHaveCount(0);
  expect(await header.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath("invoice-home-compact.png") });
  await button("Customize workspace").click();
  await page.getByLabel("Work format").selectOption("documents");
  await button("Save changes").click();
  await expect(header.locator(".primary")).toContainText("Search documents");
  await expect(button("Chart library")).toHaveCount(0);
  await expect(button("New invoice register")).toHaveCount(0);
  expect(desktop.run("chart", "list")).toHaveLength(1);
});

test("document actions stay focused on text even with a saved chart", async ({ page, desktop }) => {
  const path = desktop.file("Orders.csv", "Item,Amount\nTape,2\nGlue,4\n");
  desktop.run("chart", "create", "--file", path, "--x", "Item", "--y", "Amount");
  await page.getByRole("button", { name: "Skip setup" }).click();
  await expect(page.getByRole("button", { name: "Chart library" })).toBeVisible();
  await desktop.open(desktop.file("Agreement.md", "Draft agreement"));
  await page.keyboard.press("Meta+j");
  const menu = page.getByRole("toolbar", { name: "Available actions" });
  await expect(menu.getByRole("button", { name: "Summarize" })).toBeVisible();
  await expect(menu.getByRole("button", { name: /chart/i })).toHaveCount(0);
});

test("Documents keeps files, reviews and linked charts available without creation tools", async ({
  page,
  desktop,
}) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const path = desktop.file("Orders.csv", "Item,Amount\nTape,2\nGlue,4\n");
  const chart = desktop.run("chart", "create", "--file", path, "--x", "Item", "--y", "Amount");
  await page.getByText("Documents", { exact: true }).click();
  await button("Continue").click();
  await button("Skip for now").click();
  await expect(button("Customize workspace")).toBeVisible();
  await expect(button("Chart library")).toHaveCount(0);
  await button("Create project").click();
  await expect(page.getByLabel("Project starter")).toHaveCount(0);
  await button("Choose folder").click();
  await page.getByRole("dialog").getByRole("button", { name: "Create project" }).click();
  const tabs = page.getByLabel("Project pages");
  await expect(tabs.getByText("Documents")).toHaveAttribute("aria-current", "page");
  await expect(button("Register")).toHaveCount(0);
  await expect(button("Extract fields")).toHaveCount(0);
  await expect(tabs.getByText("Review")).toBeVisible();
  await tabs.getByText("Overview").click();
  await button("Add block").click();
  await expect(button("Checklist")).toBeVisible();
  await expect(button("Live chart")).toHaveCount(0);
  await expect(button("Table view")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+j");
  await expect(button("Ask")).toBeVisible();
  for (const name of [
    "Create chart",
    "Chart library",
    "SQL editor",
    "Create view",
    "Enrich records",
    "Extract fields",
  ])
    await expect(button(name)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+k");
  const search = page.getByRole("searchbox", { name: "Search documents" });
  await search.fill(chart.appLink);
  await search.press("Enter");
  await expect(page.getByRole("dialog", { name: "Saved chart" })).toBeVisible();
  await page.keyboard.press("Escape");
  await desktop.open(desktop.file("Original.xlsx"));
  const workbook = page.getByRole("toolbar", { name: "Workbook tools" });
  await expect(workbook).toBeVisible();
  await expect(workbook.getByText("SQL")).toHaveCount(0);
  await expect(workbook.getByText("Chart", { exact: true })).toHaveCount(0);
  const dataset = join(desktop.home, "Orders.parquet");
  copyFileSync(resolve("desktop/tests/fixtures/Orders.parquet"), dataset);
  await desktop.open(dataset);
  const toolbar = page.getByRole("toolbar", { name: "Dataset tools" });
  await expect(toolbar).toBeVisible();
  await expect(toolbar.getByText(/SQL|Create chart/)).toHaveCount(0);
});

test("an invoice register supports manual values and approved extraction of Total alone", async ({
  page,
  desktop,
}, info) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  copyFileSync(resolve("desktop/examples/Invoices/Cedar.txt"), join(desktop.home, "Cedar.txt"));
  await page.getByText("Invoices & bookkeeping", { exact: true }).click();
  await button("Continue").click();
  await button("Skip for now").click();
  await button("New invoice register").click();
  await expect(page.getByLabel("Project starter")).toHaveValue("invoices");
  await button("Choose folder").click();
  await page.getByLabel("Project name").fill("Vendor invoices");
  await page.getByRole("dialog").getByRole("button", { name: "Create project" }).click();
  await expect(page.getByLabel("Project pages").getByText("Register")).toHaveAttribute(
    "aria-current",
    "page",
  );
  await page.getByTitle("Cedar.txt · Supplier").click();
  await button("Edit value").click();
  await page.getByRole("textbox", { name: "Supplier" }).fill("Cedar Office");
  await button("Save correction").click();
  await expect(page.locator(".manual-tag")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTitle("Cedar.txt · Supplier")).toContainText("Cedar Office");
  await page.screenshot({ path: info.outputPath("invoice-register.png") });
  expect(desktop.run("jobs")).toEqual([]);
  const model = await localModel(() => ({
    values: { total: { value: 225, quote: "Total  $225.00", ref: 8 } },
  }));
  try {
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
    await page.reload();
    await page.locator(".project-line").getByText("Vendor invoices").click();
    await page.getByTitle("Cedar.txt · Total").click();
    await button("Preview this field").click();
    await button("Prepare preview").click();
    await expect(page.locator(".project-approval")).toBeVisible();
    expect(model.prompts).toHaveLength(0);
    await button("Create preview").click();
    await button("Review suggestion").click();
    await expect(page.locator(".sample-line")).toContainText("225");
    await expect(page.getByText("Source matched")).toBeVisible();
    expect(model.prompts).toHaveLength(1);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Meta+,");
    await button("Features").click();
    await page.getByRole("switch", { name: "Register tools" }).click();
    await button("Save changes").click();
    const tabs = page.getByLabel("Project pages");
    await expect(tabs.getByText("Documents")).toHaveAttribute("aria-current", "page");
    await expect(button("Register")).toHaveCount(0);
    await tabs.getByText("Review").click();
    await page.locator(".plan-list-item").click();
    await expect(page.locator(".sample-line")).toContainText("225");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Meta+,");
    await button("Features").click();
    await button("Restore recommended").click();
    await button("Save changes").click();
    await tabs.getByText("Register").click();
    await expect(page.getByTitle("Cedar.txt · Supplier")).toContainText("Cedar Office");
  } finally {
    model.stop();
  }
});
