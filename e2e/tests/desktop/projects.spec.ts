import { copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";
import { localModel } from "./model";

const fields = [
  { label: "Supplier", type: "text", id: "vendor" },
  { label: "Total", type: "currency", id: "amount" },
  { label: "Due date", type: "date", id: "due" },
];
const invoice = (vendor: string, n: number) =>
  `Supplier ${vendor}\nTotal $${n}\nDue date 2026-06-12\n`;
const demo = (prompt: string) => {
  if (prompt.startsWith("Design a concise")) return { fields };
  const name = prompt.match(/Supplier (Acme|Harbor|Cascade|Ridge)/)?.[1] ?? "Acme";
  const amount = Number(prompt.match(/Total \$(\d+)/)?.[1]);
  return {
    values: {
      vendor: { value: name, quote: `Supplier ${name}`, ref: 1 },
      amount: { value: amount, quote: `Total $${amount}`, ref: 2 },
      due: { value: "2026-06-12", quote: "Due date 2026-06-12", ref: 3 },
    },
  };
};

test("project overview, local search, evidence navigation and page persistence", async ({
  desktop,
  page,
}, info) => {
  desktop.file("May invoice.md", invoice("Acme", 855));
  desktop.file("June invoice.txt", invoice("Cascade", 712));
  desktop.file("Customers.csv", "Name,Region\nCascade,East\nAcme,North\n");
  await page.screenshot({ path: info.outputPath("home.png") });
  await page.getByLabel("Create project", { exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Choose folder").click();
  await dialog.getByLabel("Project name").fill("Vendor invoices");
  await dialog.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("heading", { name: "Vendor invoices" })).toBeVisible();
  await expect(page.locator(".index-label")).toContainText("3 documents");
  await page.getByLabel("Edit text block").fill("Track **monthly spending** across vendors.");
  await page.getByRole("heading", { name: "Vendor invoices" }).click();
  await page.getByRole("button", { name: "Add block", exact: true }).click();
  await page.getByRole("button", { name: "Checklist", exact: true }).click();
  await page.getByLabel("Edit todo block").fill("Verify supplier addresses");
  await page.getByLabel("Checklist item").check();
  await page.getByRole("button", { name: "Add block", exact: true }).click();
  await page.getByRole("button", { name: "Live chart", exact: true }).click();
  await expect(page.locator(".chart-line")).toHaveCount(3);
  await expect(page.locator(".saved-label")).toHaveText("Saved locally");
  await page.screenshot({ path: info.outputPath("overview.png") });
  await expectDesktopAccessibility(page);
  await page.keyboard.press("Meta+k");
  await dialog.getByRole("searchbox").fill("Cascade");
  await dialog.getByLabel("File type").selectOption("txt");
  await expect(dialog.locator(".project-hits button")).toHaveCount(1);
  await dialog.locator(".project-hits button").click();
  const preview = page.getByRole("dialog", { name: "Source preview" });
  await expect(preview.locator("mark")).toHaveText("Supplier Cascade");
  await preview.getByText("Open source").click();
  await expect(page.locator(".file-tab.active")).toContainText("June invoice.txt");
  await expect(page.locator(".status-bar")).toContainText("selected");
  await page.reload();
  await page.locator(".project-line").getByText("Vendor invoices").click();
  await expect(page.getByLabel("Checklist item")).toBeChecked();
  await expect(page.locator(".page-text strong")).toHaveText("monthly spending");
  await page.getByLabel("Project settings").click();
  await dialog.getByText("Pause", { exact: true }).click();
  await expect(dialog.getByText("Resume", { exact: true })).toBeVisible();
  await dialog.getByText("Remove", { exact: true }).click();
  await page.getByRole("button", { name: "Remove project", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Workspace" })).toBeVisible();
  expect(desktop.read(join(desktop.home, "May invoice.md"))).toContain("Acme");
});

test("project extraction previews three files and produces a reviewable register, saved views and export", async ({
  desktop,
  page,
}, info) => {
  const model = await localModel((_, prompt) => demo(prompt));
  try {
    const suppliers = ["Acme", "Harbor", "Cascade", "Ridge"];
    for (const [i, v] of suppliers.entries())
      desktop.file(`${v} invoice.txt`, invoice(v, 225 + i * 150));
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
    const project = desktop.run(
      "project",
      "create",
      "Accounts payable",
      "--root",
      desktop.home,
      "--wait",
    );
    await page.reload();
    await page.locator(".project-line").getByText("Accounts payable").click();
    await page.getByRole("button", { name: "Extract fields" }).click();
    const dialog = page.getByRole("dialog");
    await dialog
      .getByRole("textbox", { name: "What should each record contain?" })
      .fill("Extract supplier, total and due date.");
    await dialog.getByText("Prepare preview").click();
    await expect(dialog.locator(".project-approval")).toContainText("3 of 4 documents");
    expect(model.prompts).toHaveLength(0);
    await dialog.getByText("Create preview").click();
    await dialog.getByText("Review suggestion").click();
    await expect(dialog.locator(".sample-tabs button")).toHaveCount(3);
    await expect(dialog.locator(".sample-line")).toHaveCount(3);
    await expect(dialog.getByText("Source matched")).toHaveCount(3);
    await page.screenshot({ path: info.outputPath("preview.png") });
    await expectDesktopAccessibility(page);
    const pending = () => desktop.run("project", "show", project.id).pending;
    const original = pending();
    expect(original).toHaveLength(1);
    await dialog.getByText("Revise preview").click();
    await dialog.getByText("Prepare preview").click();
    await dialog.getByRole("button", { name: "Deny" }).click();
    await expect(dialog.locator(".project-approval")).toHaveCount(0);
    expect(pending()).toEqual(original);
    expect(model.prompts).toHaveLength(4);
    await page.keyboard.press("Escape");
    await page.getByLabel("Project pages").getByText("Review").click();
    await page.locator(".plan-list-item").click();
    await dialog.getByText("Revise preview").click();
    await dialog.getByText("Edit proposed fields").click();
    await dialog.getByLabel("Field 1 name").fill("Payee");
    await dialog.getByLabel("Field 1 instructions").fill("Use the supplier's full name");
    await page.screenshot({ path: info.outputPath("revise.png") });
    await dialog.getByText("Prepare preview").click();
    await expect(dialog.locator(".project-approval")).toContainText("3 of 4 documents");
    expect(pending()).toEqual(original);
    await dialog.getByText("Create preview").click();
    await dialog.getByText("Review suggestion").click();
    await expect(dialog.locator(".sample-line").first()).toContainText("Payee");
    expect(pending()).toHaveLength(1);
    expect(pending()[0].id).not.toBe(original[0].id);
    expect(model.prompts.at(-1)).toContain("Use the supplier's full name");
    await dialog.getByText("Run on 4 documents").click();
    await dialog.getByText("Review values").click();
    const table = page.getByRole("table", { name: "Document updates" });
    await expect(table.locator("tbody tr")).toHaveCount(4);
    await page.screenshot({ path: info.outputPath("review.png") });
    await table.getByLabel("Select all visible records").check();
    await page.getByText("Accept 12 matched").click();
    await expect(page.getByText("No pending document updates")).toBeVisible();
    await page.getByLabel("Project pages").getByText("Register").click();
    await page.getByTitle("Acme invoice.txt · Total", { exact: true }).click();
    await expect(dialog.getByText("Total $225")).toBeVisible();
    await page.screenshot({ path: info.outputPath("evidence.png") });
    await expectDesktopAccessibility(page);
    await dialog.getByText("Edit value").click();
    await dialog.getByRole("spinbutton").fill("230");
    await dialog.getByRole("button", { name: "Save correction" }).click();
    await expect(dialog.getByText("Manual correction takes priority")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByText("Filter & group").click();
    await dialog.getByLabel("View name").fill("High value");
    await dialog.getByLabel("Sort by").selectOption("amount");
    await dialog.getByLabel("Descending order").check();
    await dialog.getByText("Add filter").click();
    await dialog.getByLabel("Filter field 1").selectOption("amount");
    await dialog.getByLabel("Filter operator 1").selectOption("gt");
    await dialog.getByLabel("Filter value 1").fill("400");
    await dialog.getByText("Save view").click();
    await expect(page.getByRole("table", { name: "High value" }).locator(".row-title")).toHaveText([
      "Ridge invoice.txt",
      "Cascade invoice.txt",
    ]);
    await page.screenshot({ path: info.outputPath("view.png") });
    desktop.saveTo = join(desktop.home, "reviewed.csv");
    await page.getByLabel("Export register").selectOption("csv");
    await expect(page.getByText(/Exported 2 reviewed/)).toBeVisible();
    expect(desktop.read(desktop.saveTo)).toContain("Ridge");
    expect(desktop.read(desktop.saveTo)).not.toContain("Acme");
    expect(model.prompts.length).toBe(8);
  } finally {
    model.stop();
  }
});

test("project previews suggested view filters and matching documents before acceptance", async ({
  desktop,
  page,
}, info) => {
  desktop.file("Planning.md", "Forecast for July");
  desktop.file("Notes.md", "June 2026");
  desktop.file("Receipt.txt", "Paid in full");
  const project = desktop.run(
    "project",
    "create",
    "Monthly review",
    "--root",
    desktop.home,
    "--wait",
  );
  desktop.run(
    "project",
    "create-view",
    project.id,
    JSON.stringify({
      name: "Meeting notes",
      group: "kind",
      sort: "document",
      desc: true,
      filters: [{ field: "kind", op: "is", value: "md" }],
      hidden: ["status"],
    }),
  );
  await page.reload();
  await page.locator(".project-line").getByText("Monthly review").click();
  await page.getByLabel("Project pages").getByText("Review").click();
  await page.locator(".plan-list-item").click();
  const dialog = page.getByRole("dialog", { name: "Review suggestion" });
  await expect(dialog.getByText("Group by Type")).toBeVisible();
  await expect(dialog.getByText("Type is md")).toBeVisible();
  await expect(dialog.getByText("2 matching records")).toBeVisible();
  await expect(dialog).toContainText("Planning.md");
  await expect(dialog).not.toContainText("Receipt.txt");
  expect(desktop.run("project", "show", project.id).layout.views).toHaveLength(0);
  await page.screenshot({ path: info.outputPath("suggested-view.png") });
  await expectDesktopAccessibility(page);
  await dialog.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(page.getByLabel("Register view").locator("option:checked")).toHaveText(
    "Meeting notes",
  );
  await expect(page.getByRole("table", { name: "Meeting notes" }).locator(".row-title")).toHaveText(
    ["Planning.md", "Notes.md"],
  );
});

test("project linked records match typed keys, show worksheet evidence and follow changes", async ({
  desktop,
  page,
}, info) => {
  const xlsx = desktop.file("Catalog.xlsx");
  const write = (cell: string, value: string) => ({ type: "setCell", cell, value });
  const apply = (edits: unknown[]) => {
    const p = desktop.run("propose", xlsx, "--changes", JSON.stringify(edits));
    desktop.run("apply", p.id);
  };
  apply([
    write("A1", "Code"),
    write("B1", "Customer"),
    write("A2", "A-1"),
    write("B2", "Northwind"),
  ]);
  desktop.file("Agreement.md", "Reference A-1");
  const project = desktop.run("project", "create", "Agreements", "--root", desktop.home, "--wait");
  await page.reload();
  await page.locator(".project-line").getByText("Agreements").click();
  const tabs = page.getByLabel("Project pages");
  await tabs.getByText("Register").click();
  const dialog = page.getByRole("dialog");
  await page.getByRole("button", { name: "Add field", exact: true }).click();
  await dialog.getByLabel("Field name").fill("Code");
  await dialog.getByRole("button", { name: "Add field", exact: true }).click();
  await page.getByTitle("Agreement.md · Code", { exact: true }).click();
  await dialog.getByText("Edit value").click();
  await dialog.getByRole("textbox", { name: "Code" }).fill("a-1");
  await dialog.getByText("Save correction").click();
  await expect(dialog.getByText("Manual correction takes priority")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Field", exact: true }).click();
  await dialog.getByLabel("Field name").fill("Customer");
  await dialog.getByLabel("Field type").selectOption("link");
  await dialog.getByLabel("Register key").selectOption({ label: "Code" });
  await dialog.getByLabel("Reference table").selectOption({ label: "Catalog.xlsx" });
  await dialog.getByLabel("Worksheet").selectOption({ index: 1 });
  await dialog.getByLabel("Match column").selectOption("Code");
  await dialog.getByLabel("Return column").selectOption("Customer");
  await page.screenshot({ path: info.outputPath("link-setup.png") });
  await dialog.getByRole("button", { name: "Add field", exact: true }).click();
  const linked = page.getByTitle("Agreement.md · Customer", { exact: true });
  await expect(linked).toHaveText("Northwind");
  await linked.click();
  await expect(dialog.locator(".evidence-meta")).toContainText("B2");
  await dialog.getByText("Accept", { exact: true }).click();
  await expect(dialog.locator(".current-value")).toContainText("Northwind");
  await page.keyboard.press("Escape");
  apply([write("B2", "Adventure works")]);
  desktop.run("project", "index", project.id, "--wait");
  await expect(linked).toHaveText("Adventure works");
  await linked.click();
  await expect(dialog.locator(".current-value")).toContainText("Northwind");
  await expect(dialog.locator(".proposed-value")).toContainText("Adventure works");
  await page.screenshot({ path: info.outputPath("updated.png") });
  await dialog.getByText("Open source").click();
  await expect(page.locator(".file-tab.active")).toContainText("Catalog.xlsx");
  await expect(page.locator(".status-bar")).toContainText("B2");
});
test("project page handles slash commands, references, block reordering and project-specific actions", async ({
  page,
  desktop,
}, info) => {
  const api = await localModel((_, p) => {
    if (p.includes("User request: Add a summary") && p.includes("Tool result:"))
      return {
        action: "rowbin_update_page",
        blocks: [{ type: "summary", text: "Supplier Apex invoices are due in June." }],
      };
    if (!p.includes("Tool result:")) return { action: "rowbin_project_search", query: "Supplier" };
    return { answer: "Apex invoice, line 1." };
  });
  try {
    desktop.file("Apex.txt", invoice("Apex", 700));
    desktop.run("providers", "set", "demo", "--url", api.url, "--model", "test-model", "--default");
    desktop.run("project", "create", "Quarterly review", "--root", desktop.home, "--wait");
    desktop.run("project", "create", "Other project", "--root", desktop.home, "--wait");
    await page.reload();
    await page.locator(".project-line").getByText("Quarterly review").click();
    await page.getByLabel("Edit text block").press("/");
    await page.getByRole("button", { name: "Heading", exact: true }).click();
    const heading = page.getByLabel("Edit heading block");
    await heading.fill("Upcoming payments");
    await heading.press("Enter");
    await page.getByLabel("Edit text block").fill("Review @");
    await page.getByLabel("Find a reference").fill("Apex");
    await page.getByTitle("Mention record Apex.txt").click();
    await expect(page.getByLabel("Edit text block")).toBeFocused();
    await page.keyboard.press("Escape");
    await page.locator(".project-mention").click();
    await expect(page.getByRole("dialog")).toContainText("Apex.txt");
    await page.keyboard.press("Escape");
    await page.getByLabel("Block actions").nth(1).click();
    await page.getByText("Move down").click();
    await expect(page.locator(".page-block").nth(2)).toContainText("@Apex.txt");
    await page.keyboard.press("Meta+j");
    const task = page.getByRole("dialog");
    await task.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(task.locator(".scope-line")).toContainText("Quarterly review");
    const prompt = task.getByLabel("Task instructions");
    await prompt.fill("Who is the supplier?");
    await task.getByRole("button", { name: "Run action" }).click();
    await expect(page.locator(".project-citations")).toContainText("Apex.txt · Line 1");
    await page.locator(".project-citations button").first().click();
    await expect(page.locator("mark")).toContainText("Supplier Apex");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Meta+j");
    await task.getByRole("button", { name: "Generate summary" }).click();
    await prompt.fill("Add a summary");
    await task.getByRole("button", { name: "Run action" }).click();
    await page.getByText("Review suggestion").click();
    const review = page.getByRole("dialog");
    await review.getByRole("button", { name: "Accept", exact: true }).click();
    await expect(page.locator(".page-summary")).toContainText("Supplier Apex");
    await expect(page.getByText("Review suggestion")).toHaveCount(0);
    await expect(page.getByText("Suggestion handled")).toBeVisible();
    await page.screenshot({ path: info.outputPath("project-summary.png") });
    await expectDesktopAccessibility(page);
    await page.setViewportSize({ width: 980, height: 720 });
    await expect(page.locator(".explorer")).toBeHidden();
    await page.getByLabel("Project pages").getByText("Register").click();
    await expect(page.locator(".project-table")).toBeVisible();
    await page.screenshot({ path: info.outputPath("compact.png") });
    await page.setViewportSize({ width: 1350, height: 800 });
    await page.locator(".project-line").getByText("Other project").click();
    await page.keyboard.press("Meta+j");
    await task.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(task.locator(".scope-line")).toContainText("Other project");
    await expect(prompt).toHaveValue("");
    await page.keyboard.press("Escape");
    await page.locator(".project-line").getByText("Quarterly review").click();
    await page.locator(".agent-panel").getByText("All activity").click();
    await expect(page.locator(".job-item").filter({ hasText: "Quarterly review" })).toHaveCount(2);
    expect(api.prompts.at(-1)).not.toContain("Who is the supplier?");
    await expect(page.locator(".page-summary")).toContainText("Supplier Apex");
  } finally {
    api.stop();
  }
});

test("project search opens OCR pages, matching CSV cells and Word paragraphs by keyboard", async ({
  desktop,
  page,
}, info) => {
  test.setTimeout(75000);
  copyFileSync(resolve("./desktop/tests/fixtures/reader.pdf"), join(desktop.home, "Scanned.pdf"));
  desktop.file("Contacts.csv", "Name,Country,City\nLark,Canada,Ottawa\nPine,France,Paris");
  const doc = desktop.file("Terms.docx");
  const proposal = desktop.run(
    "propose",
    doc,
    "--changes",
    JSON.stringify([{ type: "appendText", value: "Fixed rate agreement" }]),
  );
  desktop.run("apply", proposal.id);
  desktop.run("ocr-packs", "default", "eng,rus");
  desktop.run("project", "create", "Audit records", "--root", desktop.home, "--wait");
  await page.reload();
  const search = async (term: string) => {
    await page.keyboard.press("Meta+k");
    const dialog = page.getByRole("dialog", { name: "Search documents" });
    const input = dialog.getByRole("searchbox");
    await input.fill(term);
    await expect(dialog.locator(".project-hits button")).toHaveCount(1);
    await input.press("Enter");
    const panel = page.getByRole("dialog", { name: "Source preview" });
    await expect(panel.locator(".source-passage")).toContainText(term);
    return panel;
  };
  const evidence = await search("Москва");
  await expect(evidence.locator(".evidence-meta")).toContainText("Page 2");
  await expect(evidence.locator(".source-method")).toContainText("OCR");
  await page.screenshot({ path: info.outputPath("evidence-ocr.png") });
  await expectDesktopAccessibility(page);
  await evidence.getByText("Open source").click();
  const reader = page.locator(".pdf-reader");
  await expect(reader.getByLabel("Page number")).toHaveValue("2");
  await expect(reader.locator('[data-page="2"] .pdf-text-layer')).toContainText("Москва");
  const row = await search("Paris");
  await expect(row.locator(".evidence-meta")).toContainText("C3");
  await row.getByText("Open source").click();
  await expect(page.getByRole("gridcell", { name: "C3", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const word = await search("agreement");
  await expect(word.locator(".evidence-meta")).toContainText("Paragraph");
  await word.getByText("Open source").click();
  await expect(page.locator(".file-tab.active")).toContainText("Terms.docx");
  await expect(page.locator(".document-frame .paged-editor__page").first()).toBeVisible();
  await expect(page.getByText("Fixed rate agreement", { exact: true }).first()).toBeAttached();
  await expect(page.getByText("Open the evidence preview to see this paragraph.")).toHaveCount(0);
});

test("project draft stays with the original page and competing saves offer conflict recovery", async ({
  desktop,
  page,
}) => {
  const a = desktop.run("project", "create", "First page", "--root", desktop.home, "--wait");
  const b = desktop.run("project", "create", "Second page", "--root", desktop.home, "--wait");
  await page.reload();
  const go = async (name: string) => {
    await page.locator(".project-line").getByText(name, { exact: true }).click();
    await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  };
  const show = (id: string) => desktop.run("project", "show", id);
  await go(a.name);
  await page.getByLabel("Edit text block").fill("First draft only");
  await go(b.name);
  expect(show(a.id).layout.blocks[0].text).toBe("First draft only");
  expect(show(b.id).layout.blocks[0].text).toBe("");
  await page.getByLabel("Edit text block").fill("Desktop copy");
  const before = show(b.id);
  const change = {
    blocks: [{ ...before.layout.blocks[0], text: "CLI copy" }, ...before.layout.blocks.slice(1)],
  };
  desktop.run(
    "project",
    "layout",
    b.id,
    JSON.stringify(change),
    "--version",
    String(before.version),
  );
  const conflict = page.locator(".page-blocks .conflict");
  await expect(conflict).toContainText("The overview changed elsewhere");
  expect(show(b.id).layout.blocks[0].text).toBe("CLI copy");
  await conflict.getByText("Keep draft").click();
  await expect(page.locator(".saved-label")).toHaveText("Saved locally");
  expect(show(b.id).layout.blocks[0].text).toBe("Desktop copy");
  expect(show(a.id).layout.blocks[0].text).toBe("First draft only");
});

test("project invoice example keeps embedded views, charts and SQL consistent after a correction", async ({
  desktop,
  page,
}, info) => {
  const sample = resolve("./desktop/examples/Invoices");
  for (const name of ["Cedar.txt", "Harbor.md", "Linden.txt", "Willow.md", "Teams.csv"]) {
    copyFileSync(join(sample, name), join(desktop.home, name));
  }
  const project = desktop.run(
    "project",
    "create",
    "June invoices",
    "--root",
    desktop.home,
    "--wait",
  );
  const run = (cmd: string, ...args: string[]) => desktop.run("project", cmd, project.id, ...args);
  type Row = { id: string; name: string; revision: string };
  const rows: Row[] = run("records").items;
  const source = rows.find((r) => r.name === "Teams.csv");
  expect(source).toBeDefined();
  const view = {
    id: "bills",
    name: "Invoice register",
    sort: "due",
    hidden: ["kind", "status"],
    filters: [{ field: "kind", op: "not", value: "csv" }],
  };
  const layout = {
    fields: [
      fields[0],
      {
        id: "team",
        label: "Team",
        type: "link",
        lookup: { field: "document", file: source?.id, key: "Document", display: "Team" },
      },
      fields[2],
      fields[1],
    ],
    views: [view],
    blocks: [
      { id: "intro", type: "text", text: "**Accounts payable** · June 2026" },
      { id: "check", type: "todo", checked: true, text: "Match each invoice to its team" },
      { id: "summary", type: "heading", text: "Spending by team (USD)" },
      { id: "amounts", type: "chart", group: "team", view: view.id, value: "amount" },
      { id: "register", type: "view", view: view.id },
    ],
  };
  run("layout", JSON.stringify(layout), "--version", String(project.version));
  const table = run("records", "--view", view.id);
  const entries = table.items.map((r: Row) => ({ file: r.id, revision: r.revision }));
  expect(
    run("review", "accept", JSON.stringify(entries), "--epoch", String(table.epoch)).reviewed,
  ).toBe(4);
  for (const row of table.items as Row[]) {
    const source = desktop.read(join(desktop.home, row.name));
    const correct = (id: string, v: string) => run("manual", row.id, id, row.revision, v);
    correct("vendor", source.match(/Supplier +(.+)/)?.[1] ?? "");
    correct("amount", source.match(/Total +\$(\d+)/)?.[1] ?? "");
    correct("due", source.match(/Due date +(.+)/)?.[1] ?? "");
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.reload();
  await page.locator(".project-line").getByText(project.name).click();
  const totals = page.locator(".chart-line strong");
  await expect(totals).toHaveText([/1,?050/, "750"]);
  const register = page.getByRole("table", { name: view.name });
  await expect(register.locator(".row-title")).toHaveText([
    "Cedar.txt",
    "Harbor.md",
    "Linden.txt",
    "Willow.md",
  ]);
  await page.screenshot({ path: info.outputPath("invoices.png") });
  await expectDesktopAccessibility(page);
  await register.getByTitle("Cedar.txt · Total").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Edit value").click();
  await dialog.getByRole("spinbutton").fill("275");
  await dialog.getByRole("button", { name: "Save correction" }).click();
  await expect(totals).toHaveText([/1,?050/, "800"]);
  await page.keyboard.press("Escape");
  expect(
    run("query", "SELECT Team, sum(Total) FROM data GROUP BY Team ORDER BY Team", "--view", view.id)
      .rows,
  ).toEqual([
    ["Marketing", 1050],
    ["Operations", 800],
  ]);
  await page.getByText("Open register").click();
  await expect(page.getByLabel("Register view")).toHaveValue(view.id);
  await expect(page.getByTitle("Cedar.txt · Total")).toHaveText("275");
  expect(desktop.read(join(desktop.home, "Cedar.txt"))).toContain("Total  $225.00");
});

test("project action shows the SQL and exact scope before sending a filtered enrichment preview", async ({
  desktop,
  page,
}, info) => {
  const sql = "SELECT _id, document FROM data WHERE kind = 'md'";
  const model = await localModel((n, prompt) => {
    if (n === 1) return { action: "rowbin_query", sql };
    if (n === 2)
      return {
        action: "rowbin_enrich",
        fields,
        prompt: "Find the supplier, total and due date.",
      };
    return demo(prompt);
  });
  try {
    desktop.file("Acme.md", invoice("Acme", 225));
    desktop.file("Harbor.md", invoice("Harbor", 375));
    desktop.file("Private.txt", "Unrelated text stays local");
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
    const project = desktop.run(
      "project",
      "create",
      "Vendor payments",
      "--root",
      desktop.home,
      "--wait",
    );
    await page.setViewportSize({ width: 1520, height: 980 });
    await page.reload();
    await page.locator(".project-line").getByText(project.name).click();
    await page.keyboard.press("Meta+j");
    const task = page.getByRole("dialog");
    await task.getByRole("button", { name: "Ask", exact: true }).click();
    const prompt = task.getByLabel("Task instructions");
    await prompt.fill(
      "Use SQL to select Markdown invoices and enrich them with supplier, total and due date.",
    );
    await task.getByRole("button", { name: "Run action" }).click();
    const approval = page.locator(".project-approval");
    await expect(approval).toContainText("2 of 2 documents");
    await expect(approval.locator(".source-passage")).toHaveText(sql);
    await approval.getByText("Documents", { exact: true }).click();
    await expect(approval).toContainText("Acme.md");
    await expect(approval).toContainText("Harbor.md");
    await expect(approval).not.toContainText("Private.txt");
    expect(model.prompts).toHaveLength(2);
    expect(model.prompts.join(" ")).not.toContain("Supplier Acme");
    await page.screenshot({ path: info.outputPath("sql-approval.png") });
    await page.getByText("Create preview", { exact: true }).click();
    await page.getByText("Review suggestion", { exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Extraction preview" });
    await expect(dialog.locator(".sample-tabs button")).toHaveCount(2);
    await dialog.getByText("Selection query").click();
    await expect(dialog.locator(".source-passage")).toHaveText(sql);
    await dialog.getByRole("button", { name: "Reject", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(model.prompts).toHaveLength(4);
    expect(model.prompts.join(" ")).not.toContain("Unrelated text");
    const after = desktop.run("project", "show", project.id);
    expect(after.pending).toHaveLength(0);
    expect(after.layout.fields).toHaveLength(0);
  } finally {
    model.stop();
  }
});
