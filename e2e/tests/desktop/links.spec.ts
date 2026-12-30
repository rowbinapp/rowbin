import { copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Page } from "@playwright/test";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";

async function paste(page: Page, url: string) {
  await page.keyboard.press("Meta+k");
  const query = page.getByRole("searchbox", { name: "Search documents" });
  await query.fill(url);
  await query.press("Enter");
}
async function clipboard(page: Page) {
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
  return async () => {
    await expect(page.locator("body")).toHaveAttribute("data-copied", /^rowbin:\/\//);
    const value = await page.locator("body").getAttribute("data-copied");
    return value ?? "";
  };
}

test("local deep links restore a CSV selection and reject changed and unknown targets", async ({
  desktop,
  page,
}, info) => {
  const copy = await clipboard(page);
  const path = desktop.file("Forecast.csv", "Month,Amount\nMay,200\nJune,900\nJuly,1300\n");
  const text = desktop.file("Review.md", "## Revenue\nCompare these numbers.");
  await desktop.open(path);
  const grid = page.getByRole("grid", { name: "CSV data" });
  await grid.getByRole("gridcell", { name: "A2", exact: true }).click();
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Meta+j");
  await page.getByRole("button", { name: "Copy link to selection" }).click();
  const url = await copy();
  expect(url).toContain("?range=A2:B3");
  expect(url).not.toContain("Forecast");
  await desktop.open(text);
  await paste(page, url);
  await expect(page.locator(".file-tab.active")).toHaveText("Forecast.csv");
  await expect(page.locator(".status-bar")).toContainText("A2:B3");
  await page.keyboard.press("Meta+k");
  await page.getByRole("searchbox", { name: "Search documents" }).fill(url);
  await expect(page.getByRole("button", { name: "Open in Rowbin" })).toBeVisible();
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("open-link.png") });
  await page.keyboard.press("Escape");
  await paste(page, `${url}&apply=true`);
  await expect(page.getByRole("dialog", { name: "Link unavailable" })).toContainText("unavailable");
  await page.keyboard.press("Escape");
  desktop.file("Forecast.csv", "Month,Amount\nMay,900\n");
  await paste(page, url);
  await expect(page.getByRole("dialog", { name: "Link unavailable" })).toContainText("changed");
  await page.keyboard.press("Escape");
  expect(desktop.run("jobs")).toEqual([]);
});

test("text deep links locate the same Unicode excerpt after switching files", async ({
  desktop,
  page,
}) => {
  const copy = await clipboard(page);
  const path = desktop.file("Memo.txt", "One\n🌿 Alpha\n🌿 Alpha\n");
  const other = desktop.file("Second.txt", "Other");
  await desktop.open(path);
  const editor = page.locator(".file-view.current .cm-content");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+Home");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+End");
  await page.keyboard.press("Meta+j");
  await page.getByRole("button", { name: "Copy link to selection" }).click();
  const url = await copy();
  expect(desktop.run("link", "--resolve", url)).toMatchObject({
    range: "3",
    firstCharacter: 3,
    lastCharacter: 7,
  });
  await desktop.open(other);
  await paste(page, url);
  await expect(page.locator(".file-tab.active")).toHaveText("Memo.txt");
  await expect(page.locator(".status-bar")).toContainText("5 selected");
});

test("review link focuses only the named pending proposal and never accepts it", async ({
  desktop,
  page,
}) => {
  const path = desktop.file("Note.md", "Hello");
  const proposal = desktop.run(
    "propose",
    path,
    "--changes",
    JSON.stringify([{ type: "appendText", value: " world." }]),
  );
  const { appLink } = desktop.run("link", "--review", proposal.id);
  await paste(page, appLink);
  await expect(page.getByRole("dialog", { name: "Changes to Note.md" })).toContainText("world");
  expect(desktop.read(path)).toBe("Hello");
  await page.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await paste(page, appLink);
  await expect(page.getByRole("dialog", { name: "Link unavailable" })).toBeVisible();
});

test("links open a cold workbook range, scanned PDF page and Word paragraph", async ({
  desktop,
  page,
}) => {
  const path = desktop.file("Report.xlsx");
  const word = desktop.file("Terms.docx");
  const item = desktop.run(
    "propose",
    word,
    "--changes",
    JSON.stringify([{ type: "replaceParagraph", paragraph: 1, value: "Important terms" }]),
  );
  desktop.run("apply", item.id);
  const pdf = join(desktop.home, "Report.pdf");
  copyFileSync(resolve("./desktop/tests/fixtures/reader.pdf"), pdf);
  desktop.run("ocr-packs", "default", "eng,rus");
  await page.reload();
  await paste(page, desktop.run("link", path, "--sheet", "Sheet1", "--range", "A1:B3").appLink);
  await expect(page.locator(".file-tab.active")).toHaveText("Report.xlsx");
  await expect(page.locator(".status-bar")).toContainText("Sheet1 · A1:B3");
  await paste(page, desktop.run("link", pdf, "--page", "2").appLink);
  const reader = page.locator(".pdf-reader");
  await expect(reader.getByLabel("Page number")).toHaveValue("2");
  await expect(reader.locator('[data-page="2"] .pdf-text-layer')).toContainText("Москва");
  await paste(page, desktop.run("link", word, "--paragraph", "1").appLink);
  await expect(page.locator(".file-tab.active")).toHaveText("Terms.docx");
  await expect(page.locator(".document-frame .paged-editor__page").first()).toBeVisible();
  await expect(page.getByText("Important terms", { exact: true }).first()).toBeAttached();
  await expect(page.locator(".conflict")).toHaveCount(0);
  await paste(page, desktop.run("link", path, "--sheet", "Sheet1", "--range", "C4:D7").appLink);
  await expect(page.locator(".status-bar")).toContainText("Sheet1 · C4:D7");
});
test("a project link restores the named saved view and an activity link never approves a job", async ({
  desktop,
  page,
}) => {
  desktop.file("Report.md", "Hello");
  const project = desktop.run("project", "create", "Audit", "--root", desktop.home, "--wait").id;
  const { version } = await desktop.rpc<{ version: number }>({
    op: "project",
    action: "get",
    project,
  });
  await desktop.rpc({
    op: "project",
    action: "layout",
    project,
    version,
    views: [
      { id: "pending", name: "Invoices", filters: [{ field: "kind", op: "not", value: "csv" }] },
    ],
  });
  await paste(page, desktop.run("link", "--project", project, "--view", "pending").appLink);
  await expect(page.getByLabel("Register view")).toHaveValue("pending");
  await desktop.rpc({
    op: "setSettings",
    name: "commands",
    value: [{ name: "echo", command: "/bin/echo", enabled: true }],
  });
  const first = desktop.run("run", "echo", "--", "First check");
  desktop.run("run", "echo", "--", "Second check");
  await paste(page, desktop.run("link", "--activity", first.id).appLink);
  await expect(page.locator(".approval")).toContainText("First check");
  expect(desktop.run("job", first.id).status).toBe("waiting");
});
