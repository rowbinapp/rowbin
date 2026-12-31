import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";

test.use({ isolatedAgents: true, restoreTabs: true });
test("select a range, preview protected names, approve once and review undo", async ({
  desktop,
  page,
}, info) => {
  const names = ["Alpha.txt", "Bravo.csv", "Charlie.md"];
  for (const name of names) desktop.file(name, "line 1\n");
  const main = page.getByRole("main");
  await main.getByRole("button", { name: "Open folder", exact: true }).click();
  await main.getByRole("checkbox", { name: "Select Alpha.txt" }).check();
  await main.getByRole("checkbox", { name: "Select Charlie.md" }).click({ modifiers: ["Shift"] });
  await expect(main.getByText("3 selected", { exact: true })).toBeVisible();
  await main.getByRole("button", { name: "Rename", exact: true }).click();
  const panel = page.getByRole("dialog");
  await panel.getByLabel("Prefix").fill("Updated ");
  await expect(panel.getByText("Updated Bravo.csv", { exact: true })).toBeVisible();
  await expectDesktopAccessibility(page);
  await panel.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(panel.getByRole("heading", { name: "Review changes", exact: true })).toBeVisible();
  await expect(panel.getByText("3 renames", { exact: true })).toBeVisible();
  expect(existsSync(join(desktop.home, "Updated Bravo.csv"))).toBe(false);
  await page.screenshot({ path: info.outputPath("review.png") });
  await expectDesktopAccessibility(page);
  await panel.getByRole("button", { name: "Apply 3 changes", exact: true }).click();
  await expect(panel.getByText("3 changes applied", { exact: true })).toBeVisible();
  for (const name of names) expect(existsSync(join(desktop.home, `Updated ${name}`))).toBe(true);
  await panel.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(panel.getByRole("heading", { name: "Review undo", exact: true })).toBeVisible();
  expect(existsSync(join(desktop.home, names[0]))).toBe(false);
  await panel.getByRole("button", { name: "Undo 3 moves", exact: true }).click();
  await expect(panel.getByText("3 moves undone", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Done", exact: true }).click();
  for (const name of names) expect(existsSync(join(desktop.home, name))).toBe(true);
  await expect(main.getByRole("checkbox", { name: "Select Alpha.txt" })).not.toBeChecked();
  await main.getByRole("checkbox", { name: "Select all files" }).check();
  await expect(main.getByText("3 selected", { exact: true })).toBeVisible();
});

test("review an agent plan from the inbox or a deep link and correct a destination", async ({
  desktop,
  page,
}, info) => {
  const operations = [];
  for (const name of ["April.md", "May.md", "June.md"]) {
    const path = desktop.file(name, "Matched invoice");
    operations.push({
      type: "move",
      path: name,
      to: `Reviewed/${name}`,
      revision: desktop.run("status", path).revision,
    });
  }
  desktop.file("Taken.md", "occupied");
  operations[1].to = "Taken.md";
  const { id } = await desktop.rpc<{ id: string }>({
    op: "shareSave",
    root: desktop.home,
    client: "custom",
  });
  const set = await desktop.rpc<{ id: string; appLink: string }>({
    op: "shareCall",
    id,
    tool: "rowbin_propose_changeset",
    arguments: {
      title: "File Q2 invoices",
      operations: [{ type: "mkdir", path: "Reviewed" }, ...operations],
    },
  });
  const inbox = page.getByRole("button", { name: /Review inbox/ });
  await expect(inbox).toContainText("1");
  await inbox.click();
  const panel = page.getByRole("dialog");
  await page.getByRole("button", { name: /Review change set File Q2 invoices/ }).click();
  await expect(panel).toContainText("Destination already exists");
  await expect(panel.getByRole("button", { name: "Apply 4 changes" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+k");
  const search = page.getByRole("searchbox", { name: "Search documents" });
  await search.fill(set.appLink);
  await search.press("Enter");
  await expect(panel.getByRole("heading", { name: "Review changes" })).toBeVisible();
  expect(desktop.run("changes", "show", set.id).status).toBe("pending");
  await page.setViewportSize({ width: 960, height: 680 });
  await page.screenshot({ path: info.outputPath("conflict.png") });
  await panel.getByRole("button", { name: "Show only conflicts" }).click();
  await expect(panel.getByRole("checkbox", { name: /^Include/ })).toHaveCount(1);
  await panel.getByRole("button", { name: "Show all changes" }).click();
  await panel.getByRole("button", { name: "Edit destination for May.md" }).click();
  await panel
    .getByLabel("Destination for May.md", { exact: true })
    .fill("Reviewed/May corrected.md");
  await panel.getByRole("checkbox", { name: "Include June.md" }).uncheck();
  await expect(panel).not.toContainText("Destination already exists");
  await panel.getByRole("button", { name: "Save review" }).click();
  await expect(panel.getByRole("button", { name: "Apply 3 changes" })).toBeEnabled();
  expect(existsSync(join(desktop.home, "Reviewed"))).toBe(false);
  await expectDesktopAccessibility(page);
  await panel.getByRole("button", { name: "Apply 3 changes" }).click();
  await expect(panel.getByText("3 changes applied", { exact: true })).toBeVisible();
  expect(existsSync(join(desktop.home, "Reviewed", "May corrected.md"))).toBe(true);
  expect(existsSync(join(desktop.home, "June.md"))).toBe(true);
  expect(desktop.read(join(desktop.home, "Taken.md"))).toBe("occupied");
  await panel.getByRole("button", { name: "Done", exact: true }).click();
  await expect(inbox).toHaveText("Review inbox");
  await page.keyboard.press("Meta+Shift+j");
  await page.getByRole("button", { name: /View change set File Q2 invoices/ }).click();
  await expect(panel.getByRole("button", { name: "Undo", exact: true })).toBeVisible();
});

test("move project files into nested folders and leave the folders in place on undo", async ({
  desktop,
  page,
}, info) => {
  const root = join(desktop.home, "Cases");
  mkdirSync(root);
  const a = desktop.file("Cases/West.md", "Regional report");
  const b = desktop.file("Cases/East.csv", "Qty\n3");
  desktop.run("project", "create", "Case files", "--root", root, "--wait");
  await page.reload();
  await page.locator(".project-card").filter({ hasText: "Case files" }).click();
  const main = page.getByRole("main");
  await main.getByText("Files", { exact: true }).click();
  await main.getByRole("checkbox", { name: "Select all files" }).check();
  await main.getByRole("button", { name: "Move", exact: true }).click();
  const panel = page.getByRole("dialog");
  await panel.getByLabel("New subfolder (optional)").fill("Reports/Q4");
  await expect(panel.getByText(join(root, "Reports/Q4/East.csv"), { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(panel).toContainText("2 moves");
  await expect(panel).toContainText("2 folders");
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("project-move.png") });
  await panel.getByRole("button", { name: "Apply 4 changes" }).click();
  await expect(panel.getByText("4 changes applied")).toBeVisible();
  expect(existsSync(a)).toBe(false);
  expect(existsSync(b)).toBe(false);
  await panel.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(panel).toContainText("Created folders will stay in place.");
  await panel.getByRole("button", { name: "Undo 2 moves" }).click();
  await expect(panel.getByText("2 moves undone")).toBeVisible();
  await panel.getByRole("button", { name: "Done", exact: true }).click();
  await expect(main.getByRole("checkbox", { name: "Select West.md" })).not.toBeChecked();
  await expect(main.getByRole("button", { name: "Reports", exact: true })).toBeVisible();
  expect(existsSync(join(root, "Reports/Q4"))).toBe(true);
  expect(desktop.read(a)).toBe("Regional report");
  expect(desktop.read(b)).toBe("Qty\n3");
});

test("filtered selection supports large agent tasks and all literal rename rules", async ({
  desktop,
  page,
}, info) => {
  desktop.file("excluded.md", "untouched");
  for (let i = 1; i <= 15; i++) desktop.file(`Draft-${String(i).padStart(2, "0")}.md`, "synthetic");
  await desktop.rpc({ op: "shareSave", root: desktop.home, client: "custom" });
  const main = page.getByRole("main");
  await main.getByRole("button", { name: "Open folder", exact: true }).click();
  await main.getByRole("searchbox", { name: "Filter folder" }).fill("Draft-");
  await main.getByRole("checkbox", { name: "Select all files" }).check();
  await expect(main.getByText("15 selected", { exact: true })).toBeVisible();
  await main.getByRole("button", { name: "Prepare task", exact: true }).click();
  const panel = page.getByRole("dialog");
  await panel.getByLabel("Task instructions").fill("File these reports by number");
  await expect(panel.getByRole("button", { name: "Copy task", exact: true })).toBeEnabled();
  await panel.locator(".copy-task summary").click();
  const prompt = panel.locator(".copy-task pre");
  await expect(prompt).toContainText("rowbin_propose_changeset");
  await expect(prompt).toContainText("Draft-15.md");
  await expect(prompt).not.toContainText(desktop.home);
  await expect(prompt).not.toContainText("excluded.md");
  await page.keyboard.press("Escape");
  await main.getByRole("button", { name: "Rename", exact: true }).click();
  await panel.getByLabel("Find", { exact: true }).fill("Draft-");
  await panel.getByLabel("Replace with").fill("Report ");
  await panel.getByLabel("Prefix").fill("Q4 ");
  await panel.getByLabel("Suffix").fill(" Final");
  await panel.getByRole("checkbox", { name: /Add numbering/ }).check();
  await expect(panel.getByText("Q4 Report 15 Final 15.md", { exact: true })).toBeVisible();
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("rules.png") });
  await panel.getByRole("button", { name: "Review changes", exact: true }).click();
  await panel.getByRole("button", { name: "Apply 15 changes", exact: true }).click();
  await expect(panel).toContainText("15 changes applied");
  await expectDesktopAccessibility(page);
  expect(existsSync(join(desktop.home, "Q4 Report 01 Final 01.md"))).toBe(true);
  expect(desktop.read(join(desktop.home, "excluded.md"))).toBe("untouched");
});

test("a resolved conflict requires an explicit save before the desktop enables Apply", async ({
  desktop,
  page,
}) => {
  const path = desktop.file("original.md", "my file");
  const to = desktop.file("occupied.md", "other");
  const review = await desktop.rpc<{ id: string }>({
    op: "changes",
    action: "plan",
    plan: { title: "File report", operations: [{ type: "move", path, to }] },
  });
  renameSync(to, join(desktop.home, "other.md"));
  await page.getByRole("button", { name: /Review inbox/ }).click();
  await page.getByRole("button", { name: "Review change set File report" }).click();
  const panel = page.getByRole("dialog");
  await expect(panel).toContainText("Review updated");
  await expect(panel.getByRole("button", { name: "Apply 1 change" })).toHaveCount(0);
  await panel.getByRole("button", { name: "Save review" }).click();
  await expect(panel.getByText(/Version 2/)).toBeVisible();
  await panel.getByRole("button", { name: "Apply 1 change" }).click();
  await expect(panel).toContainText("1 change applied");
  expect(desktop.run("changes", "show", review.id).status).toBe("completed");
});

test("inline name corrections protect extensions and unsaved review edits", async ({
  desktop,
  page,
}) => {
  const path = desktop.file("notes.md", "document");
  const set = await desktop.rpc<{ id: string }>({
    op: "changes",
    action: "plan",
    plan: {
      title: "File notes",
      operations: [{ type: "move", path, to: join(desktop.home, "initial.md") }],
    },
  });
  await page.getByRole("button", { name: /Review inbox/ }).click();
  await page.getByRole("button", { name: "Review change set File notes" }).click();
  const panel = page.getByRole("dialog", { name: "Review changes" });
  await panel.getByRole("button", { name: "Edit destination for notes.md" }).click();
  const input = panel.getByLabel("Destination for notes.md", { exact: true });
  await expect(input).toBeFocused();
  await page.keyboard.insertText("Final report");
  await expect(input).toHaveValue(join(desktop.home, "Final report.md"));
  await page.keyboard.press("Escape");
  const question = page.getByRole("dialog", { name: "Discard your review edits?" });
  await question.getByRole("button", { name: "Keep editing" }).click();
  await expect(input).toHaveValue(join(desktop.home, "Final report.md"));
  await panel.getByRole("button", { name: "Save review" }).click();
  await expect(panel.getByText(/Version 2/)).toBeVisible();
  expect(desktop.run("changes", "show", set.id).operations[0].to).toBe(
    join(desktop.home, "Final report.md"),
  );
  expect(existsSync(path)).toBe(true);
  await panel.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Proposal rejected" })).toBeVisible();
  expect(existsSync(path)).toBe(true);
  expect(existsSync(join(desktop.home, "Final report.md"))).toBe(false);
});

test("an open document follows CLI approval and reviewed undo without losing its working copy", async ({
  desktop,
  page,
}) => {
  const path = desktop.file("Before.md", "First line");
  const to = join(desktop.home, "After.md");
  const status = desktop.run("status", path);
  await desktop.rpc({
    op: "edit",
    path,
    revision: status.revision,
    changes: [{ type: "appendText", value: " draft" }],
  });
  await desktop.open(path);
  const editor = page.locator(".file-view.current .cm-content").first();
  await expect(editor).toContainText("First line draft");
  const set = await desktop.rpc<{ id: string }>({
    op: "changes",
    action: "plan",
    plan: { operations: [{ type: "move", path, to }] },
  });
  desktop.run("changes", "apply", set.id, "--version", "1", "--confirm");
  await expect(page.locator(".file-tab.active")).toContainText("After.md");
  await expect(editor).toContainText("First line draft");
  expect(desktop.read(to)).toBe("First line");
  const reverse = desktop.run("changes", "undo", set.id);
  desktop.run("changes", "apply", reverse.id, "--version", "1", "--confirm");
  await expect(page.locator(".file-tab.active")).toContainText("Before.md");
  await expect(editor).toContainText("First line draft");
  expect(desktop.read(path)).toBe("First line");
});
