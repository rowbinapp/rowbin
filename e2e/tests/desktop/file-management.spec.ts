import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";

test.use({ isolatedAgents: true, restoreTabs: true });

test("Files opens directly and keeps folder operations safe across desktop and CLI", async ({
  desktop,
  page,
}, info) => {
  await expect(page.getByRole("heading", { name: "Files", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Welcome to Rowbin" })).toHaveCount(0);
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("files.png") });
  const path = desktop.file("Bundle.zip", "original");
  const other = desktop.file("Existing.zip", "other");
  const main = page.getByRole("main");
  const panel = page.getByRole("dialog");
  await main.getByRole("button", { name: "Open folder", exact: true }).click();
  await main.getByRole("button", { name: "New folder", exact: true }).click();
  await panel.getByLabel("Folder name").fill("Archive");
  await panel.getByRole("button", { name: "Create folder" }).click();
  await expect(main.getByRole("button", { name: "Archive", exact: true })).toBeVisible();
  await main.getByRole("button", { name: "Manage Bundle.zip" }).click();
  await panel.getByRole("button", { name: "Duplicate", exact: true }).click();
  await panel.getByLabel("File name").fill("Existing.zip");
  await panel.getByRole("button", { name: "Save copy" }).click();
  await expect(panel.getByRole("alert")).toContainText("exists");
  expect(desktop.read(other)).toBe("other");
  await panel.getByLabel("File name").fill("Backup.zip");
  await panel.getByRole("button", { name: "Save copy" }).click();
  await expect(main.getByRole("button", { name: "Manage Backup.zip" })).toBeVisible();
  expect(desktop.read(join(desktop.home, "Backup.zip"))).toBe("original");
  await main.getByRole("button", { name: "Manage Bundle.zip" }).click();
  await panel.getByRole("button", { name: "Rename", exact: true }).click();
  await panel.getByLabel("File name").fill("Package.zip");
  await panel.getByRole("button", { name: "Apply rename" }).click();
  await expect(main.getByRole("button", { name: "Manage Package.zip" })).toBeVisible();
  expect(existsSync(path)).toBe(false);
  await main.getByRole("button", { name: "Manage Package.zip" }).click();
  await panel.getByRole("button", { name: "Move to Trash" }).click();
  await expect(panel.getByRole("button", { name: "Confirm Trash" })).toBeVisible();
  await page.keyboard.press("Escape");
  expect(desktop.read(join(desktop.home, "Package.zip"))).toBe("original");
  await page.setViewportSize({ width: 960, height: 680 });
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("folder.png") });
});

test("local project links have a skippable scoped connection and explicit copy path", async ({
  desktop,
  page,
}, info) => {
  const root = join(desktop.home, "team");
  mkdirSync(root);
  const external = desktop.file("Outside.md", "not shared");
  const project = desktop.run("project", "create", "Team", "--root", root, "--wait");
  await page.reload();
  await page.locator(".project-card").filter({ hasText: "Team" }).click();
  const main = page.getByRole("main");
  const panel = page.getByRole("dialog");
  desktop.paths = [external];
  await main.getByRole("button", { name: "Add files", exact: true }).click();
  await expect(panel.getByRole("radio", { name: "Link in place" })).toBeChecked();
  await panel.getByRole("button", { name: "Add files", exact: true }).click();
  const offer = main.getByRole("region", { name: "Work with an agent" });
  await expect(offer.getByText("Outside.md", { exact: true })).toBeVisible();
  const linked = main.getByRole("button", { name: `Outside.md ${desktop.home}`, exact: true });
  await expect(linked).toBeVisible();
  expect(existsSync(join(root, "Outside.md"))).toBe(false);
  expect(desktop.run("project", "links", project.id)).toHaveLength(1);
  await offer.getByRole("button", { name: "Connect an agent", exact: true }).click();
  await expect(panel.getByText(desktop.home, { exact: true })).toBeVisible();
  await expect(panel.getByText(/Includes supported files/)).toBeVisible();
  await panel.getByRole("button", { name: "Cancel" }).click();
  await offer.getByRole("button", { name: "Not now" }).click();
  await expect(offer).toBeHidden();
  await expect(linked).toBeVisible();
  expect((await desktop.rpc<{ items: unknown[] }>({ op: "shareList" })).items).toEqual([]);
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("linked.png") });
  await main.getByRole("button", { name: "Copy into project", exact: true }).click();
  await panel.getByRole("button", { name: "Copy file" }).click();
  await expect.poll(() => existsSync(join(root, "Outside.md"))).toBe(true);
  expect(readFileSync(external, "utf8")).toBe("not shared");
  expect(desktop.run("project", "links", project.id)).toEqual([]);
});

test("new files offer a checked clipboard task for a matching connection, never a model request", async ({
  desktop,
  page,
}, info) => {
  const grant = await desktop.rpc<{ id: string }>({
    op: "shareSave",
    root: desktop.home,
    client: "custom",
  });
  desktop.saveTo = join(desktop.home, "Notes.txt");
  await page.keyboard.press("Meta+n");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /Plain text/ })
    .click();
  const main = page.getByRole("main");
  const panel = page.getByRole("dialog");
  await main.getByRole("button", { name: "Prepare task", exact: true }).click();
  await panel.getByLabel("Task instructions").fill("Find follow-ups");
  await expect(panel.getByRole("button", { name: "Copy task", exact: true })).toBeEnabled();
  await panel.locator(".copy-task summary").click();
  await expect(panel.locator(".copy-task pre")).toContainText("Notes.txt");
  await expect(panel.locator(".copy-task pre")).not.toContainText(desktop.home);
  expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("task.png") });
  await desktop.rpc({ op: "shareRemove", id: grant.id });
  await panel.getByRole("button", { name: "Copy task", exact: true }).click();
  await expect(panel.getByRole("alert")).toBeVisible();
  expect(desktop.run("jobs")).toHaveLength(0);
  await page.keyboard.press("Escape");
  await page.reload();
  await expect(main.getByRole("button", { name: "Prepare task" })).toHaveCount(0);
  expect(existsSync(desktop.saveTo)).toBe(true);
});

test("project creation offers a scoped review with other formats off by default", async ({
  desktop,
  page,
}) => {
  writeFileSync(join(desktop.home, "sample.csv"), "a,b\n1,2\n");
  await page.getByRole("button", { name: "New project", exact: true }).first().click();
  const panel = page.getByRole("dialog");
  await panel.getByRole("button", { name: "Choose folder" }).click();
  await panel.getByLabel("Project name").fill("New work");
  await panel.getByRole("button", { name: "Create project" }).click();
  await page
    .getByRole("main")
    .getByRole("button", { name: "Connect an agent", exact: true })
    .first()
    .click();
  await expect(panel.getByText(desktop.home, { exact: true })).toBeVisible();
  const client = panel.getByRole("checkbox", { name: "Other MCP client" });
  if (!(await client.isVisible())) await panel.getByText("Other agents", { exact: true }).click();
  await client.check();
  await panel.getByText(/^Advanced permissions/).click();
  const option = panel.getByRole("checkbox", { name: "Organize other file types" });
  await expect(option).not.toBeChecked();
  await option.check();
  await panel.getByRole("button", { name: "Review access" }).click();
  await expect(panel).toContainText("Other file types");
  await expectDesktopAccessibility(page);
  expect((await desktop.rpc<{ items: unknown[] }>({ op: "shareList" })).items).toHaveLength(0);
  await panel.getByRole("button", { name: "Connect and verify" }).click();
  await expect(panel).toContainText("tools verified");
  await panel.getByRole("button", { name: "Done" }).click();
  const shares = await desktop.rpc<{ items: { root: string; otherFiles: boolean }[] }>({
    op: "shareList",
  });
  expect(shares.items).toMatchObject([{ root: desktop.home, otherFiles: true }]);
});

test("manage the open file and follow a rename while keeping the editor and history", async ({
  page,
  desktop,
}) => {
  const path = desktop.file("Notes.md", "Keep this");
  desktop.paths = [path];
  const main = page.getByRole("main");
  await main.getByRole("button", { name: /^Open file/ }).click();
  const bar = page.locator(".app-header");
  await bar.getByRole("button", { name: "Manage Notes.md" }).click();
  const panel = page.getByRole("dialog");
  await panel.getByRole("button", { name: "Rename", exact: true }).click();
  await panel.getByLabel("File name").fill("Revised.md");
  await panel.getByRole("button", { name: "Apply rename" }).click();
  await expect(bar.getByRole("button", { name: "Revised.md", exact: true })).toBeVisible();
  expect(existsSync(path)).toBe(false);
  await page.reload();
  await expect(bar.getByRole("button", { name: "Revised.md", exact: true })).toBeVisible();
  expect(desktop.read(join(desktop.home, "Revised.md"))).toBe("Keep this");
  await bar.getByRole("button", { name: "Manage Revised.md" }).click();
  await expect(panel.getByRole("button", { name: "Version history" })).toBeVisible();
});

test("choosing an archive offers management and describes the optional grant", async ({
  desktop,
  page,
}) => {
  const path = desktop.file("Unopened.zip", "opaque");
  desktop.paths = [path];
  await page
    .getByRole("main")
    .getByRole("button", { name: /^Open file/ })
    .click();
  const panel = page.getByRole("dialog");
  await expect(panel.getByText(/Available for file management only/)).toBeVisible();
  await panel.getByRole("button", { name: "Connect an agent" }).click();
  await expect(panel.getByText(/To include this file type/)).toBeVisible();
  await panel.getByText(/^Advanced permissions/).click();
  await expect(
    panel.getByRole("checkbox", { name: "Organize other file types" }),
  ).not.toBeChecked();
  await panel.getByRole("button", { name: "Cancel" }).click();
  expect((await desktop.rpc<{ items: unknown[] }>({ op: "shareList" })).items).toEqual([]);
});

test("opening several other files keeps every selection available for an agent task", async ({
  desktop,
  page,
}) => {
  const paths = ["Archive.zip", "Design.png"].map((name) => desktop.file(name, "opaque"));
  await desktop.rpc({ op: "shareSave", root: desktop.home, client: "custom", otherFiles: true });
  desktop.paths = paths;
  await page
    .getByRole("main")
    .getByRole("button", { name: /^Open file/ })
    .click();
  const panel = page.getByRole("dialog");
  await expect(panel.getByRole("button", { name: "Manage Design.png" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Manage Archive.zip" })).toBeVisible();
  await panel.getByRole("button", { name: "Prepare task", exact: true }).click();
  await panel.getByLabel("Task instructions").fill("Organize by file type");
  await panel.locator(".copy-task summary").click();
  const preview = panel.locator(".copy-task pre");
  await expect(preview).toContainText("Archive.zip");
  await expect(preview).toContainText("Design.png");
  await expect(preview).not.toContainText(desktop.home);
  await expect(preview).not.toContainText("opaque");
  await expectDesktopAccessibility(page);
});
