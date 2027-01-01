import { copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";
import { localModel } from "./model";

test("reconcile the next invoices, correct an exception, reopen the review and rerun without model calls", async ({
  desktop,
  page,
}, info) => {
  const model = await localModel((_, prompt) => {
    const quote = prompt.match(/\$\d+\.00/)?.[0] ?? "";
    return { values: { total: { value: Number(quote.slice(1)), quote } } };
  });
  try {
    for (const name of ["Cedar.txt", "Harbor.md", "Linden.txt", "Willow.md", "Teams.csv"]) {
      copyFileSync(resolve("desktop/examples/Invoices", name), join(desktop.home, name));
    }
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
    const { id, version } = desktop.run(
      "project",
      "create",
      "Accounts payable",
      "--root",
      desktop.home,
      "--wait",
    );
    const project = (cmd: string, ...args: string[]) => desktop.run("project", cmd, id, ...args);
    const sheet = project("records", "--kind", "csv").items[0].id;
    const fields = [
      { id: "total", type: "currency", label: "Total", currencyCode: "USD" },
      {
        id: "team",
        type: "link",
        label: "Team",
        lookup: { field: "document", file: sheet, key: "Document", display: "Team" },
      },
    ];
    const views = [
      { id: "assigned", name: "Assigned", filters: [{ field: "team", op: "filled" }] },
    ];
    project("layout", JSON.stringify({ fields, views }), "--version", String(version));
    await page.reload();
    await page.locator(".project-line").getByText("Accounts payable").click();
    await page.getByLabel("Project pages").getByText("Register").click();
    await page.getByLabel("Register view").selectOption("assigned");
    const dialog = page.getByRole("dialog");
    const button = (name: string) => dialog.getByRole("button", { name, exact: true });
    const open = () => page.getByRole("button", { name: "Workflows", exact: true }).click();
    const sums = page.locator(".register-sums");
    await page.getByRole("button", { name: "Save as workflow" }).click();
    await expect(dialog.getByLabel("Destination view")).toHaveValue("assigned");
    await dialog.getByLabel("Workflow name").fill("Monthly invoices");
    await expect(dialog.getByLabel("Make this workflow available")).not.toBeChecked();
    await page.screenshot({ path: info.outputPath("editor.png") });
    await expectDesktopAccessibility(page);
    await button("Save workflow").click();
    async function extract(count: number) {
      await button("Extract fields").click();
      await expect(dialog.locator(".project-approval")).toContainText(`${count} provider requests`);
      await button("Approve run").click();
      await button("Review suggestion").click();
      await expect(dialog.getByRole("heading", { name: "Review Monthly invoices" })).toBeVisible();
    }
    async function correct(name: string, value: string) {
      await button(`Edit Team in ${name}`).click();
      await dialog.getByRole("textbox", { name: "Team" }).fill(value);
      await button("Save correction").click();
      await expect(dialog.getByText(value, { exact: true })).toBeVisible();
    }
    await button("Run workflow").click();
    expect(model.prompts).toHaveLength(0);
    await extract(4);
    await correct("Linden.txt", "Research");
    await button("Apply 4 changes").click();
    await expect(sums).toContainText("1,800.00");
    expect(model.prompts).toHaveLength(4);
    desktop.file(
      "Harbor.md",
      desktop.read(join(desktop.home, "Harbor.md")).replace("375.00", "425.00"),
    );
    desktop.file("Juniper.txt", "Juniper Press\nTotal $190.00\n");
    project("index", "--wait");
    await open();
    await button("Run workflow").click();
    await expect(dialog.locator(".workflow-files > div")).toHaveCount(2);
    await page.screenshot({ path: info.outputPath("preview.png") });
    expect(model.prompts).toHaveLength(4);
    await extract(2);
    await expect(button("Apply 2 changes")).toBeDisabled();
    await expect(dialog.getByText("No row matches this key")).toBeVisible();
    await button("1 document needs attention").click();
    await expect(dialog.getByRole("region", { name: "Juniper.txt" })).toBeFocused();
    await page.screenshot({ path: info.outputPath("exception.png") });
    await expectDesktopAccessibility(page);
    await dialog.locator(".workflow-quote").filter({ hasText: "$425.00" }).click();
    const source = page.getByRole("dialog", { name: "Source preview" });
    await expect(source.locator("mark")).toContainText("425");
    await source.getByRole("button", { name: "Close dialog" }).click();
    await correct("Juniper.txt", "Finance");
    await expect(dialog.locator(".workflow-totals")).toContainText("2,040.00");
    await button("Close").click();
    await page.getByLabel("Project pages").getByText("Review").click();
    await page.locator(".plan-list-item").filter({ hasText: "Monthly invoices" }).click();
    await expect(dialog.locator(".workflow-totals")).toContainText("1,800.00");
    await page.screenshot({ path: info.outputPath("apply.png") });
    await button("Apply 2 changes").click();
    await expect(sums).toContainText("2,040.00");
    await expect(page.getByLabel("Register view")).toHaveValue("assigned");
    const linden = project("records", "--filter", "Linden").items[0];
    expect(linden.cells.team.manual.value).toBe("Research");
    await open();
    await button("Run workflow").click();
    await expect(dialog.getByText("Already up to date")).toBeVisible();
    expect(model.prompts).toHaveLength(6);
    await button("Back to workflows").click();
    await button("Run history for Monthly invoices").click();
    await expect(dialog.getByText(/2 applied, 0 skipped/)).toBeVisible();
    await button("Back to workflows").click();
    await button("Edit Monthly invoices").click();
    await dialog.getByLabel("Workflow name").fill("Monthly expenses");
    await button("Save workflow").click();
    await button("Delete Monthly expenses").click();
    await button("Delete workflow").click();
    await expect(dialog.getByText("Repeat a register review")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sums).toContainText("2,040.00");
  } finally {
    model.stop();
  }
});

test("a compact manual review retries skipped documents and includes the hidden currency column", async ({
  desktop,
  page,
}, info) => {
  desktop.file("Bundle.txt", "Order confirmation, USD 170");
  const { id, version } = desktop.run(
    "project",
    "create",
    "Orders",
    "--root",
    desktop.home,
    "--wait",
  );
  const fields = [
    { id: "amount", label: "Amount", type: "currency", currencyField: "code" },
    { id: "code", label: "Currency", type: "text" },
  ];
  const views = [{ id: "totals", name: "Totals", hidden: ["code"], filters: [] }];
  desktop.run(
    "project",
    "layout",
    id,
    JSON.stringify({ fields, views }),
    "--version",
    String(version),
  );
  await page.reload();
  await page.locator(".project-line").getByText("Orders").click();
  await page.getByLabel("Project pages").getByText("Register").click();
  await page.getByLabel("Register view").selectOption("totals");
  await page.getByRole("button", { name: "Save as workflow" }).click();
  await page.setViewportSize({ width: 640, height: 660 });
  const dialog = page.getByRole("dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await expect(dialog.getByLabel("Include Currency")).toBeChecked();
  await expect(dialog.getByLabel("Workflow name")).toHaveValue("Totals");
  await button("Save workflow").click();
  await button("Run workflow").click();
  await button("Review manually").click();
  await expect(button("Apply 1 change")).toBeDisabled();
  await button("Preview Bundle.txt").click();
  const source = page.getByRole("dialog", { name: "Source preview" });
  await expect(source).toContainText("Order confirmation, USD 170");
  await source.getByRole("button", { name: "Close dialog" }).click();
  await dialog.getByLabel("Skip Bundle.txt").check();
  await button("Skip all documents").click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Workflows", exact: true }).click();
  await button("Run workflow").click();
  await dialog.getByLabel("Include previously skipped documents").check();
  await button("Review manually").click();
  await expect(dialog.getByText("Previously skipped", { exact: true })).toBeVisible();
  const correct = async (label: string, value: string) => {
    await button(`Edit ${label} in Bundle.txt`).click();
    await dialog.getByLabel(label, { exact: true }).fill(value);
    await button("Save correction").click();
    await expect(button(`Undo correction for ${label} in Bundle.txt`)).toBeEnabled();
  };
  await correct("Amount", "170");
  await expect(button("Apply 1 change")).toBeDisabled();
  await correct("Currency", "USD");
  await expect(dialog.locator(".workflow-totals")).toContainText("170.00");
  await page.screenshot({ path: info.outputPath("manual.png") });
  await expectDesktopAccessibility(page);
  await button("Apply 1 change").click();
  await expect(dialog).toHaveCount(0);
  const { items } = desktop.run("project", "records", id);
  expect(items[0].cells.code.manual.value).toBe("USD");
  expect(items[0].cells.amount.manual.value).toBe(170);
});

test("a reviewer can jump straight to an exception on the next page", async ({ desktop, page }) => {
  for (let i = 1; i <= 21; i++)
    desktop.file(`Contract-${String(i).padStart(2, "0")}.txt`, "Vendor Apex");
  const { id, version } = desktop.run(
    "project",
    "create",
    "Procurement",
    "--root",
    desktop.home,
    "--wait",
  );
  desktop.run(
    "project",
    "layout",
    id,
    JSON.stringify({ fields: [{ id: "vendor", label: "Vendor", type: "text" }] }),
    "--version",
    String(version),
  );
  const command = (action: string, ...args: string[]) =>
    desktop.run("project", "workflow", action, id, ...args);
  const wf = command("save", JSON.stringify({ name: "Check vendors", fields: ["vendor"] }));
  const { preview, files } = command("preview", wf.id);
  const { run } = command("run", wf.id, "--preview", preview);
  const decisions = files
    .slice(0, 20)
    .map(({ id: file }: { id: string }) => ({ file, values: { vendor: "Apex" } }));
  command("review", run, "--version", "1", "--changes", JSON.stringify(decisions));
  await page.reload();
  await page.locator(".project-line").getByText("Procurement").click();
  await page.getByRole("button", { name: "Workflows", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await button("Review changes").click();
  await expect(dialog.getByText("1–20 of 21")).toBeVisible();
  await expect(button("Apply 21 changes")).toBeDisabled();
  await button("1 document needs attention").click();
  await expect(dialog.getByRole("region", { name: "Contract-21.txt" })).toBeFocused();
  await dialog.getByLabel("Skip Contract-21.txt").check();
  await button("Apply 20 changes").click();
  await expect(dialog).toHaveCount(0);
  expect(command("preview", wf.id).counts).toMatchObject({ unchanged: 20, skipped: 1 });
});
