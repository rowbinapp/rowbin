import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";

test("local history depth warns before reducing and trims on the next save", async ({
  desktop,
  page,
}, info) => {
  const file = desktop.file("Versions.csv", "Region,Total\nWest,0\n");
  for (const value of ["1", "2"]) {
    const edit = desktop.run(
      "propose",
      file,
      "--changes",
      JSON.stringify([{ type: "setCell", cell: "B2", value }]),
    );
    desktop.run("apply", edit.id, "--save");
  }
  const dialog = page.getByRole("dialog", { name: "Settings" });
  const configure = async () => {
    await page.keyboard.press("Meta+,");
    await dialog.getByRole("button", { name: "Features", exact: true }).click();
  };
  const limit = dialog.getByRole("spinbutton", { name: "Versions per file" });
  const save = dialog.getByRole("button", { name: "Save changes" });
  await desktop.open(file);
  await configure();
  await expect(limit).toHaveValue("30");
  await limit.fill("1");
  await save.click();
  await expect(limit).toBeFocused();
  await limit.fill("2");
  await expect(dialog.getByText(/next save will remove/)).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await configure();
  await expect(limit).toHaveValue("30");
  await limit.fill("2");
  await expect(limit).toBeInViewport();
  await limit.click({ trial: true });
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("history-limit.png"), animations: "disabled" });
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(desktop.run("versions", "list", file).versions).toHaveLength(3);
  await page.reload();
  await desktop.open(file);
  await configure();
  await expect(limit).toHaveValue("2");
  await page.keyboard.press("Escape");
  await page.getByRole("gridcell", { name: "B2", exact: true }).dblclick();
  await page.getByLabel("Edit cell").fill("3");
  await page.keyboard.press("Enter");
  await desktop.save();
  await page.getByRole("button", { name: "Version history", exact: true }).click();
  const history = page.getByRole("dialog", { name: "Version history" });
  await expect(history.locator(".version-item")).toHaveCount(2);
  await expect(history).toContainText("up to 2 recent versions");
});

test("compare, pin and restore local versions across reloads, keyboard saves and publish", async ({
  desktop,
  page,
}, info) => {
  const original = "Company,Revenue\nAlder,15\nLinden,20\n";
  const path = desktop.file("Sales.csv", original);
  await desktop.open(path);
  const history = page.getByRole("button", { name: "Version history", exact: true });
  const modal = page.getByRole("dialog", { name: "Version history" });
  const close = modal.getByRole("button", { name: "Close", exact: true });
  await history.click();
  await expect(modal).toContainText("start this file’s history");
  await close.click();

  const cell = page.getByRole("gridcell", { name: "B2", exact: true });
  async function fill(value: string) {
    await cell.dblclick();
    await page.getByLabel("Edit cell").fill(value);
    await page.keyboard.press("Enter");
    await expect(cell).toHaveText(value);
  }
  await fill("28");
  await desktop.save();
  expect(desktop.read(path)).toContain("Alder,28");
  await history.click();
  const changes = modal.getByRole("table", { name: "Version changes" });
  await expect(changes.getByRole("cell")).toHaveText(["15", "28"]);
  await modal.getByRole("button", { name: "Pin version", exact: true }).last().click();
  await expect(modal.getByRole("button", { name: "Unpin version" })).toHaveCount(1);
  await modal.getByRole("button", { name: "Restore as new version" }).click();
  await expect(cell).toHaveText("15");
  await expect(page.locator(".local-version")).toContainText("Local version");
  expect(desktop.read(path)).toContain("Alder,28");
  await fill("36");
  await page.keyboard.press("Meta+s");
  await expect(page.locator(".status-item")).toHaveText("Saved locally");
  expect(desktop.read(path)).toContain("Alder,28");
  await page.reload();
  await desktop.open(path);
  await expect(cell).toHaveText("36");
  await expect(page.locator(".status-item")).toHaveText("Saved locally");
  await history.click();
  await expect(modal.locator(".version-item")).toHaveCount(4);
  await expect(modal.getByRole("button", { name: "Unpin version" })).toHaveCount(1);
  await expect(changes.getByRole("cell")).toHaveText(["15", "36"]);
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("version-history.png") });
  await modal.getByLabel("Compare with").selectOption({ index: 2 });
  await expect(changes.getByRole("cell")).toHaveText(["15", "28"]);
  await close.click();
  const replace = page.locator(".local-version").getByText("Replace original");
  await replace.click();
  await page.getByRole("dialog").getByText("Cancel").click();
  expect(desktop.read(path)).toContain("Alder,28");
  await replace.click();
  await page.getByRole("dialog").getByText("Replace original", { exact: true }).click();
  await expect(page.locator(".local-version")).toHaveCount(0);
  expect(desktop.read(path)).toContain("Alder,36");
  await fill("40");
  await desktop.save();
  expect(desktop.read(path)).toContain("Alder,40");
});

test("local history preserves unsaved text, shows line insertions and protects an externally changed original", async ({
  desktop,
  page,
}) => {
  const path = desktop.file("Brief.md", "# Launch\nIntro");
  const edit = desktop.run(
    "propose",
    path,
    "--changes",
    JSON.stringify([{ type: "appendText", value: "\nFollow up" }]),
  );
  desktop.run("apply", edit.id);
  await desktop.open(path);
  const preview = page.locator(".md-preview");
  await expect(preview).toContainText("Follow up");
  const history = page.getByRole("button", { name: "Version history", exact: true });
  await history.click();
  const modal = page.getByRole("dialog");
  await expect(modal.getByRole("rowheader")).toHaveText("Line 3");
  await expect(modal.getByRole("cell")).toHaveText(["Absent", "Follow up"]);
  await page.keyboard.press("Escape");
  await page.getByLabel("Markdown source").click();
  await page.keyboard.insertText("unsaved ");
  await expect(preview).toContainText("unsaved");
  await history.click();
  await modal.getByText("Original on disk", { exact: true }).first().click();
  await modal.getByText("Restore as new version").click();
  await expect(preview).not.toContainText("unsaved");
  await history.click();
  await expect(modal.getByRole("table")).toContainText("unsaved");
  await page.keyboard.press("Escape");
  writeFileSync(path, "Changed elsewhere");
  await expect(page.locator(".conflict")).toContainText("original changed");
  await expect(page.locator(".local-version").getByText("Replace original")).toBeDisabled();
  desktop.saveTo = join(desktop.home, "Copy.md");
  await page.locator(".local-version").getByText("Save a copy").click();
  await expect(page.locator(".file-tab.active")).toContainText("Copy.md");
  expect(desktop.read(path)).toBe("Changed elsewhere");
  expect(desktop.read(desktop.saveTo)).toBe("# Launch\nIntro");
});

test("Activity lets the user reject a proposal or explicitly replace the original", async ({
  page,
  desktop,
}) => {
  const path = desktop.file("Orders.csv", "Name,Orders\nBasil,2\n");
  const propose = () =>
    desktop.run(
      "propose",
      path,
      "--changes",
      JSON.stringify([{ type: "setCell", cell: "B2", value: "3" }]),
    );
  propose();
  await desktop.open(path);
  await page.getByRole("button", { name: "Agent Activity", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Changes to Orders.csv" });
  await page.getByText("Review changes").click();
  await review.getByText("Reject").click();
  await expect(review).toHaveCount(0);
  expect(desktop.run("versions", "list", path).versions).toEqual([]);
  expect(desktop.read(path)).toContain("Basil,2");
  propose();
  await page.getByText("Review changes").click();
  await review.getByText("Replace original").click();
  const confirm = page.getByRole("dialog", { name: "Replace Orders.csv?" });
  await confirm.getByText("Cancel").click();
  await expect(review).toBeVisible();
  expect(desktop.read(path)).toContain("Basil,2");
  await review.getByText("Replace original").click();
  await confirm.getByRole("button", { name: "Replace original" }).click();
  await expect(page.getByRole("gridcell", { name: "B2", exact: true })).toHaveText("3");
  expect(desktop.read(path)).toContain("Basil,3");
  expect(desktop.run("versions", "list", path).versions).toHaveLength(2);
});

test("MCP history requests show a before and after preview and require a separate publish decision", async ({
  page,
  desktop,
}) => {
  const path = desktop.file("Ledger.csv", "Name,Qty\nPencil,10\n");
  const edit = desktop.run(
    "propose",
    path,
    "--changes",
    JSON.stringify([{ type: "setCell", cell: "B2", value: "15" }]),
  );
  desktop.run("apply", edit.id, "--save");
  const original = desktop.run("versions", "list", path).versions.at(-1);
  await desktop.open(path);
  const cell = page.getByRole("gridcell", { name: "B2", exact: true });
  await expect(cell).toHaveText("15");
  const request = (mode: string, version?: string) =>
    desktop.rpc({
      op: "start",
      mode,
      path,
      origin: desktop.home,
      root: desktop.home,
      version,
      revision: desktop.run("status", path).revision,
    });
  await request("version_restore", original.id);
  await page.getByRole("button", { name: "Agent Activity", exact: true }).click();
  const panel = page.locator(".agent-panel");
  const review = panel.locator(".approval");
  await panel.locator(".job-item").filter({ hasText: "Restore locally" }).first().click();
  await expect(review.getByRole("cell")).toHaveText(["B2", "15", "10"]);
  await expectDesktopAccessibility(page);
  await review.getByRole("button", { name: "Restore locally" }).click();
  await expect(cell).toHaveText("10");
  expect(desktop.read(path)).toContain("Pencil,15");
  for (const approve of [false, true]) {
    await request("replace_original");
    await panel.getByRole("button", { name: "All activity" }).click();
    await panel
      .locator(".job-item")
      .filter({ hasText: "Replace original" })
      .filter({ hasText: "Needs review" })
      .first()
      .click();
    await expect(review.getByRole("cell")).toHaveText(["B2", "15", "10"]);
    await review.getByRole("button", { name: approve ? "Replace original" : "Deny" }).click();
    await expect(panel.locator(".turn")).toContainText(
      approve ? "Replaced the original file" : "Action declined",
    );
    expect(desktop.read(path)).toContain(approve ? "Pencil,10" : "Pencil,15");
  }
  await expect(page.locator(".local-version")).toHaveCount(0);
});

test("version comparison pages through a large set of cell changes", async ({ desktop, page }) => {
  const data = Array.from({ length: 63 }, (_, n) => `A${n},${n}`).join("\n");
  const path = desktop.file("Report.csv", `Item,Qty\n${data}\n`);
  const changes = Array.from({ length: 63 }, (_, n) => ({
    type: "setCell",
    cell: `B${n + 2}`,
    value: String(n + 1),
  }));
  desktop.run("apply", desktop.run("propose", path, "--changes", JSON.stringify(changes)).id);
  await desktop.open(path);
  await page.getByRole("button", { name: "Version history" }).click();
  const modal = page.getByRole("dialog");
  await expect(modal.getByRole("rowheader")).toHaveCount(50);
  await expect(modal.getByText("63 changes")).toBeVisible();
  await modal.getByRole("button", { name: "Next changes" }).click();
  await expect(modal.getByRole("rowheader")).toHaveCount(13);
  await expect(modal.getByRole("rowheader").last()).toHaveText("B64");
  await modal.getByRole("button", { name: "Previous changes" }).click();
  await expect(modal.getByRole("rowheader").first()).toHaveText("B2");
});
