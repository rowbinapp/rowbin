import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";
import { localModel } from "./model";

test("CSV toolbar chart button, mid-edit Actions commit, Escape cleanliness and column resize", async ({
  desktop,
  page,
}) => {
  const path = desktop.file("Sales.csv", "Team,Revenue\nGrowth,18400\nEnterprise,26700\n");
  await desktop.open(path);

  // Cancelling a cell edit before the debounce flush keeps a clean file clean.
  const b2 = page.getByRole("gridcell", { name: "B2", exact: true });
  await b2.dblclick();
  const edit = page.getByLabel("Edit cell");
  await edit.fill("99999");
  await edit.press("Escape");
  await expect(b2).toHaveText("18400");
  await expect(page.locator(".close-tab.changed")).toHaveCount(0);

  // Clicking Actions while mid-edit commits synchronously and avoids stale-version failure.
  await b2.dblclick();
  await page.getByLabel("Edit cell").fill("20000");
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /SQL editor/ }).click();
  const scope = dialog.locator(".pick-range");
  if ((await scope.getAttribute("aria-pressed")) === "true") await scope.click();
  await dialog.getByLabel("SQL statement").fill("SELECT SUM(Revenue) AS total FROM data");
  await dialog.getByRole("button", { name: "Run", exact: true }).click();
  await expect(dialog.locator(".result-data td")).toHaveText("46700");
  await page.keyboard.press("Escape");

  // CSV toolbar exposes Chart directly.
  await page
    .getByRole("toolbar", { name: "CSV tools" })
    .getByRole("button", { name: "Chart", exact: true })
    .click();
  await expect(page.getByRole("dialog", { name: "Create chart" })).toBeVisible();
  await page.keyboard.press("Escape");

  // Double-clicking the column resize handle auto-fits column width.
  const colA = page.getByRole("columnheader", { name: "A1", exact: true });
  const before = await colA.boundingBox();
  await colA.locator(".csv-resize").dblclick();
  const after = await colA.boundingBox();
  expect(before).not.toBeNull();
  expect(after).not.toBeNull();
  expect(after?.width).not.toBe(before?.width);
  await expectDesktopAccessibility(page);
});

test("typed project view filters, RecordDetail navigation, SQL button and quiet empty-schema inbox", async ({
  desktop,
  page,
}) => {
  const docs = join(desktop.home, "Bills");
  mkdirSync(docs);
  writeFileSync(join(docs, "Cedar.txt"), "Supplier Cedar\nTotal $225\nPaid Yes\n");
  writeFileSync(join(docs, "Harbor.txt"), "Supplier Harbor\nTotal $480\nPaid No\n");
  const project = desktop.run("project", "create", "Bills", "--root", docs, "--wait");

  // A brand-new project with no fields does not flood the Review inbox.
  expect(project.review).toBe(0);
  await page.reload();
  await expect(page.getByRole("button", { name: "Review inbox", exact: true })).toBeVisible();

  // Add typed fields and populate manual values so status and checkbox filters have rows.
  const layout = desktop.run(
    "project",
    "layout",
    project.id,
    JSON.stringify({
      fields: [
        { id: "total", label: "Total", type: "currency", currencyCode: "USD" },
        { id: "paid", label: "Paid", type: "checkbox" },
      ],
    }),
    "--version",
    String(project.version),
  );
  expect(layout.version).toBeGreaterThan(project.version);
  const rows = desktop.run("project", "records", project.id).items;
  const cedar = rows.find((r: { name: string }) => r.name === "Cedar.txt");
  const harbor = rows.find((r: { name: string }) => r.name === "Harbor.txt");
  desktop.run("project", "manual", project.id, cedar.id, "total", cedar.revision, "225");
  desktop.run("project", "manual", project.id, cedar.id, "paid", cedar.revision, "true");
  desktop.run("project", "manual", project.id, harbor.id, "total", harbor.revision, "480");
  desktop.run("project", "manual", project.id, harbor.id, "paid", harbor.revision, "false");
  desktop.run(
    "project",
    "review",
    project.id,
    "dismiss",
    JSON.stringify([{ file: cedar.id, revision: cedar.revision }]),
  );

  await page.reload();
  await page.locator(".project-line").getByText("Bills").click();
  await page.getByLabel("Project pages").getByText("Register").click();

  // Register toolbar exposes SQL directly.
  await page.getByRole("button", { name: "SQL", exact: true }).click();
  await expect(page.getByRole("dialog").getByLabel("SQL statement")).toBeVisible();
  await page.keyboard.press("Escape");

  // RecordDetail steps through sibling records without closing.
  await page.getByRole("button", { name: "Cedar.txt", exact: true }).click();
  const detail = page.getByRole("dialog", { name: "Record details" });
  await expect(detail).toContainText("1 of 2");
  await detail.getByRole("button", { name: "Next record" }).click();
  await expect(detail).toContainText("2 of 2");
  await expect(detail).toContainText("Harbor.txt");
  await page.keyboard.press("Escape");

  // Typed View filters map human labels ("Reviewed", "Yes") to backend values ("ready", "true").
  await page.getByText("Filter & group").click();
  const view = page.getByRole("dialog", { name: "Save a view" });
  await view.getByLabel("View name").fill("Reviewed paid");
  await view.getByText("Add filter").click();
  await expect(view.getByLabel("Filter value 1")).toHaveValue("ready");
  await view.getByText("Add filter").click();
  await view.getByLabel("Filter field 2").selectOption("paid");
  await expect(view.getByLabel("Filter value 2")).toHaveValue("true");
  await view.getByText("Save view").click();

  await expect(page.getByRole("table", { name: "Reviewed paid" }).locator(".row-title")).toHaveText(
    ["Cedar.txt"],
  );
  await expectDesktopAccessibility(page);
});

test("Actions defaults to Run in Rowbin when only an unrelated MCP share exists, and diffs highlight inline", async ({
  desktop,
  page,
}) => {
  const model = await localModel(() => ({ answer: "OK" }));
  try {
    const other = join(desktop.home, "OtherFolder");
    mkdirSync(other);
    const note = desktop.file("Notes.md", "Launch in April with 48 pages.\n");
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
    await desktop.rpc({ op: "shareSave", root: other, client: "custom" });

    // Unrelated MCP share on OtherFolder must not hijack Actions on Notes.md.
    await page.reload();
    await desktop.open(note);
    await page.keyboard.press("Meta+j");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Run in Rowbin" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(dialog.getByRole("button", { name: "Run action" })).toBeVisible();
    await page.keyboard.press("Escape");

    // Proposal review highlights word-level deletions and insertions, and Version history keeps Compare With target.
    const info = desktop.run("inspect", note);
    const p1 = desktop.run(
      "propose",
      note,
      "--revision",
      info.revision,
      "--changes",
      JSON.stringify([{ type: "replaceText", find: "April", value: "May" }]),
    );
    await page.getByRole("button", { name: "Agent Activity" }).click();
    await page.getByRole("button", { name: "Review changes" }).click();
    const review = page.getByRole("dialog", { name: /Changes to Notes\.md/ });
    await expect(review.locator("del.diff-del")).toHaveText("April");
    await expect(review.locator("ins.diff-ins")).toHaveText("May");
    await expectDesktopAccessibility(page);
    await review.getByRole("button", { name: "Keep as new version" }).click();
    await expect(review).toHaveCount(0);
    expect(p1.id).toBeTruthy();

    const afterFirst = desktop.run("inspect", note);
    const p2 = desktop.run(
      "propose",
      note,
      "--revision",
      afterFirst.revision,
      "--changes",
      JSON.stringify([{ type: "replaceText", find: "48", value: "64" }]),
    );
    desktop.run("apply", p2.id);

    await page.getByRole("button", { name: "Version history" }).click();
    const history = page.getByRole("dialog", { name: "Version history" });
    const compareWith = history.getByLabel("Compare with");
    const originalId = await compareWith
      .locator("option", { hasText: /Original on disk/ })
      .getAttribute("value");
    expect(originalId).toBeTruthy();
    await compareWith.selectOption(originalId ?? "");
    const versionButtons = history.locator(".version-item > button:first-child");
    await versionButtons.nth(0).click();
    await expect(compareWith).toHaveValue(originalId ?? "");
    await expect(history.locator("del.diff-del").first()).toBeVisible();
    await expect(history.locator("ins.diff-ins").first()).toBeVisible();
  } finally {
    model.stop();
  }
});
