import { copyFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";
import { localModel } from "./model";

test("configure provider, choose a model, ask, review, enrich and save", async ({
  desktop,
  page,
}) => {
  const model = await localModel();
  try {
    const original = "Month,Sales\nMarch,15\nApril,20\n";
    const path = desktop.file("Sales.csv", original);
    await desktop.open(path);
    await page.getByRole("button", { name: /Settings/ }).click();
    const settings = page.getByRole("dialog");
    await settings.getByText("Add endpoint").click();
    await settings.getByLabel("Provider ID").fill("offline");
    await settings.getByLabel("Display name").fill("Local test");
    await settings.getByLabel("OpenAI-compatible base URL").fill(model.url);
    const configModel = settings.getByRole("button", { name: /Choose model/ });
    await configModel.click();
    await settings.getByRole("button", { name: "Refresh models for Local test" }).click();
    await settings.getByRole("option", { name: "test-model", exact: true }).click();
    await expect(configModel).toContainText("test-model");
    expect(model.prompts).toHaveLength(0);
    await settings.getByText("Save provider").click();
    const provider = settings.locator(".provider").filter({ hasText: "Local test" });
    await provider.getByText("Check connection").click();
    await expect(provider).toContainText("Connected");
    await page.getByLabel("Close dialog").click();
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Ask", exact: true }).click();
    const task = page.getByRole("dialog");
    const panel = page.locator(".agent-panel");
    const modelMenu = task.getByRole("button", { name: /Choose model/ });
    await expect(modelMenu).toContainText("Local test");
    await modelMenu.click();
    await task.getByRole("button", { name: "Refresh models for Local test" }).click();
    const search = task.getByRole("combobox", { name: "Search models or providers" });
    await search.fill("absent");
    await expect(task.getByText("No matching models")).toBeVisible();
    await search.fill("TEST-M");
    await task.getByRole("option", { name: /test-model/ }).click();
    await task.getByLabel("Task instructions").fill("Check sales, then stage a correction");
    await task.getByRole("button", { name: "Run action" }).click();
    await expect(panel.locator(".rb-markdown")).toContainText("Total sales");
    await expect(panel.getByRole("button", { name: "[1, page 3]" })).toHaveCount(0);
    await expect(panel.locator(".rb-markdown")).toContainText("[1, page 3] · Unverified page");
    await expect(panel.locator(".query-result td")).toHaveText("35");
    await expect(panel.locator("figcaption")).toHaveText("Revenue");
    expect(model.prompts.length).toBe(3);
    await panel.getByText("Review changes").click();
    const review = page.getByRole("dialog");
    await expect(review.getByRole("cell")).toHaveText(["B2", "15", "25"]);
    expect(desktop.read(path)).toBe(original);
    await review.getByText("Keep as new version").click();
    await expect(page.getByRole("gridcell", { name: "B2" })).toHaveText("25");
    expect(desktop.read(path)).toBe(original);
    await expect(page.locator(".status-item")).toHaveText("Saved locally");
    await page.keyboard.press("Meta+j");
    await task.getByRole("button", { name: "Enrich table" }).click();
    const columns = task.getByLabel("New columns");
    await expect(columns).toBeFocused();
    await columns.fill("Category");
    await expect(task.getByLabel("Task instructions")).toHaveValue("");
    const preview = task.getByRole("button", { name: "Preview enrichment" });
    await expect(preview).toBeEnabled();
    expect(await preview.evaluate((button) => button.scrollWidth <= button.clientWidth)).toBe(true);
    await preview.click();
    await expect(panel.locator(".approval")).toContainText("2 with data");
    expect(model.prompts.length).toBe(3);
    await panel.getByText("Run enrichment").click();
    await panel.getByRole("button", { name: "Create chart with proposed columns" }).click();
    const plot = page.getByRole("dialog", { name: "Create chart" });
    await expect(plot).toContainText("Proposed columns");
    await plot.getByLabel("Category", { exact: true }).selectOption("Category");
    await plot.getByLabel("Aggregation").selectOption("count");
    await plot.getByRole("button", { name: "Data", exact: true }).click();
    await expect(plot.locator(".result-data td")).toHaveText(["High", "2"]);
    await page.keyboard.press("Escape");
    await panel.getByText("Review changes").click();
    await expect(review.getByRole("row")).toHaveCount(4);
    await review.getByText("Keep as new version").click();
    await expect(page.getByRole("gridcell", { name: "C2" })).toHaveText("High");
    await desktop.save(true);
    expect(desktop.read(path)).toBe(original);
    await page.locator(".local-version").getByText("Replace original").click();
    await page.getByRole("dialog").getByText("Replace original", { exact: true }).click();
    await expect(page.locator(".status-item")).toHaveText("Saved");
    expect(desktop.read(path)).toContain("March,25,High");
    expect(model.prompts.length).toBe(5);
    await page.reload();
    await expect(page.locator(".agent-panel")).toBeVisible();
    await page.locator(".activity").getByText("Check sales, then stage a correction").click();
    await expect(page.locator(".activity")).toContainText("Total sales");
  } finally {
    model.stop();
  }
});

test("Ask sees only the pinned PDF page and a citation jumps to the scan", async ({
  desktop,
  page,
}) => {
  const model = await localModel((n) =>
    n === 1
      ? { action: "inspect", source: 1, range: "1:5" }
      : { answer: "Invoice 1024 [1, page 2]. Other pages [1, page 3] [2, page 2]." },
  );
  try {
    const path = join(desktop.home, "Scan.pdf");
    copyFileSync(resolve("./desktop/tests/fixtures/reader.pdf"), path);
    desktop.run(
      "providers",
      "set",
      "invoices",
      "--url",
      model.url,
      "--model",
      "test-model",
      "--default",
    );
    await page.reload();
    await desktop.open(path);
    const reader = page.locator(".pdf-reader");
    await reader.getByLabel("Choose page range").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Pages", { exact: true }).fill("2");
    await dialog.getByRole("button", { name: "Pin pages" }).click();
    const panel = page.locator(".agent-panel");
    const task = dialog;
    await expect(task.getByRole("button", { name: /Choose model/ })).toContainText("invoices");
    await task.getByLabel("Task instructions").fill("What is the invoice number?");
    await task.getByRole("button", { name: "Run action" }).click();
    const citation = panel.getByRole("button", { name: "[1, page 2]" });
    await expect(citation).toBeVisible({ timeout: 20000 });
    await expect(panel.locator(".rb-markdown button")).toHaveCount(1);
    await expect(panel.locator(".rb-markdown")).toContainText("[1, page 3] · Unverified page");
    await expect(panel.locator(".rb-markdown")).toContainText("[2, page 2] · Unverified page");
    expect(model.prompts).toHaveLength(2);
    expect(model.prompts[0]).toContain("[1, page 2] (ocr)\nInvoice 1024");
    expect(model.prompts[1]).toContain("5842");
    expect(model.prompts.join(" ")).not.toMatch(
      /Quarterly report|Orange 120|Rotated shipment|%PDF|JVBERi0/,
    );
    await expect(reader.getByLabel("Page number")).toHaveValue("1");
    await citation.click();
    await expect(reader.getByLabel("Page number")).toHaveValue("2");
    await expect(reader.locator('[data-page="2"] .pdf-text-layer')).toContainText("5842");
    await reader.getByLabel("Go to page 1").click();
    await expect(reader.getByLabel("Page number")).toHaveValue("1");
    await panel.getByRole("button", { name: "Scan.pdf · Page 2" }).click();
    await expect(reader.getByLabel("Page number")).toHaveValue("2");
  } finally {
    model.stop();
  }
});

test("a CLI command appears in Activity with arguments and requires explicit approval", async ({
  page,
  desktop,
}) => {
  await desktop.rpc({
    op: "setSettings",
    name: "commands",
    value: [{ name: "say", command: "/bin/echo", enabled: true }],
  });
  const launch = desktop.run("run", "say", "--", "sample argument");
  expect(launch.status).toBe("waiting");
  await page.getByRole("button", { name: "Agent Activity", exact: true }).click();
  await page.locator(".job-item").first().click();
  await expect(page.locator(".approval")).toContainText("sample argument");
  await page.getByText("Allow once").click();
  await expect(page.locator(".activity .turn")).toContainText("stdout");
  expect(desktop.run("job", launch.id).result.stdout).toBe("sample argument\n");
});

test("runs a registered command without a model and supports denying a second run", async ({
  page,
  desktop,
}) => {
  await desktop.rpc({
    op: "setSettings",
    name: "commands",
    value: [{ name: "echo", command: "/bin/echo", args: ["fixed"], enabled: true }],
  });
  await page.getByRole("button", { name: "Agent Activity", exact: true }).click();
  for (const allow of [true, false]) {
    await page.getByRole("button", { name: "Run a tool" }).click();
    const form = page.getByRole("dialog");
    await form.getByLabel("Additional arguments").fill("first arg\n$HOME");
    await form.getByRole("button", { name: "Review request" }).click();
    const approval = page.locator(".approval");
    await expect(approval).toContainText("fixed");
    await expect(approval).toContainText("$HOME");
    await approval.getByRole("button", { name: allow ? "Allow once" : "Deny" }).click();
    await expect(page.locator(".activity .turn")).toContainText(
      allow ? "fixed first arg $HOME" : "Action declined",
    );
    await page.getByRole("button", { name: "All activity" }).click();
  }
});
test("discovers an MCP tool, inspects its schema, reviews the request and reads the structured result", async ({
  page,
  desktop,
}) => {
  desktop.file("Plans.txt", "Subscription test");
  await desktop.rpc({
    op: "setSettings",
    name: "servers",
    value: [
      {
        name: "local",
        command: desktop.cli,
        args: ["mcp", "serve", "--root", desktop.home],
        enabled: true,
      },
    ],
  });
  await page.getByRole("button", { name: "Agent Activity", exact: true }).click();
  await page.getByRole("button", { name: "Run a tool" }).click();
  const form = page.getByRole("dialog");
  await form.getByRole("button", { name: "Discover tools" }).click();
  await form.getByRole("combobox", { name: "Tool", exact: true }).selectOption("rowbin_inspect");
  await form.getByText("Argument schema").click();
  await expect(form.locator("pre")).toContainText("path");
  const args = form.getByLabel("JSON arguments");
  await args.fill("[]");
  await form.getByRole("button", { name: "Review request" }).click();
  await expect(form.getByRole("alert")).toContainText("JSON object");
  await args.fill(JSON.stringify({ path: "Plans.txt" }));
  await form.getByRole("button", { name: "Review request" }).click();
  const approval = page.locator(".approval");
  await expect(approval).toContainText("Plans.txt");
  await approval.getByRole("button", { name: "Allow once" }).click();
  await expect(page.locator(".activity .turn")).toContainText("Subscription test");
});

test("pinned text survives focus changes and scopes the model and local SQL", async ({
  desktop,
  page,
}) => {
  const model = await localModel((n) => {
    if (n === 1) return { action: "inspect", range: "1:2" };
    if (n === 2) return { action: "query", sql: "SELECT content FROM data" };
    if (n === 3)
      return {
        action: "propose",
        changes: [{ type: "replaceText", find: "Hidden", value: "Gone" }],
      };
    return { answer: "Read excerpt." };
  });
  try {
    desktop.run(
      "providers",
      "set",
      "local",
      "--url",
      model.url,
      "--model",
      "test-model",
      "--default",
    );
    await page.reload();
    const path = desktop.file("Notes.txt", "Visible private_token\nHidden second_token");
    await desktop.open(path);
    const source = page.getByLabel("Plain text");
    await expect(source).toContainText("Visible");
    await source.focus();
    for (const _ of "Visible") await page.keyboard.press("Shift+ArrowRight");
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Ask", exact: true }).click();
    const task = page.getByRole("dialog");
    const panel = page.locator(".agent-panel");
    const selection = task.getByRole("button", { name: /7 characters/ });
    await task.getByLabel("Task instructions").focus();
    await expect(selection).toHaveAttribute("aria-pressed", "true");
    await task.getByLabel("Task instructions").fill("Use this excerpt");
    await task.getByRole("button", { name: "Run action" }).click();
    await expect(panel.locator(".rb-markdown")).toContainText("Read excerpt");
    expect(model.prompts).toHaveLength(4);
    for (const p of model.prompts) {
      expect(p).toContain("Visible");
      expect(p).not.toMatch(/private_token|second_token/);
    }
    expect(model.prompts[3]).toContain("outside the selected text");
    expect(desktop.run("proposals", "list")).toHaveLength(0);
    await page.keyboard.press("Meta+j");
    await task.getByRole("button", { name: "SQL editor" }).click();
    await task.getByRole("button", { name: "Run", exact: true }).click();
    await expect(task.locator(".query-result td")).toHaveText(["1", "Visible"]);
    writeFileSync(path, "New text");
    await task.getByRole("button", { name: "Run", exact: true }).click();
    await expect(task.getByRole("alert")).toContainText(/changed|Conflict/i);
  } finally {
    model.stop();
  }
});

test("Repeat or refine restores all sources and model without sending prior messages", async ({
  desktop,
  page,
}) => {
  const model = await localModel((n) => ({ answer: n === 1 ? "Previous reply" : "The follow-up" }));
  try {
    desktop.run("providers", "set", "sample", "--url", model.url, "--model", "default-model");
    const first = desktop.file("Memo.md", "Excerpt\nPrivate note");
    const other = desktop.file(
      "Sales.csv",
      "Place,Total,Contact\nEast,4,unshared\nWest,8,unshared\n",
    );
    const { id } = await desktop.rpc<{ id: string }>({
      op: "start",
      mode: "ask",
      provider: "sample",
      model: "test-model",
      skill: "Quality audit",
      prompt: "Original chat",
      sources: [
        { path: first, selection: "Excerpt" },
        { path: other, range: "A1:B3" },
      ],
    });
    await expect.poll(() => desktop.run("job", id).status).toBe("completed");
    await page.reload();
    await page.getByRole("button", { name: "Agent Activity", exact: true }).click();
    const panel = page.locator(".agent-panel");
    await panel.getByText("Original chat", { exact: true }).click();
    await panel.getByText("Repeat or refine", { exact: true }).click();
    const task = page.getByRole("dialog");
    await expect(task.getByRole("button", { name: /Choose model/ })).toContainText(
      /sample\s*·\s*test-model/,
    );
    await expect(task.getByLabel("Skill", { exact: true })).toHaveCount(0);
    await expect(task.locator(".pick-range").first()).toHaveAttribute("aria-pressed", "true");
    await expect(task.locator(".source-label")).toContainText("2 files included");
    await expect(task.locator(".attached")).toContainText("A1:B3");
    await expect(task.getByLabel("Task instructions")).toHaveValue(
      /Original chat[\s\S]*Check duplicates/,
    );
    await task.getByLabel("Task instructions").fill("Follow-up request");
    await task.getByRole("button", { name: "Run action", exact: true }).click();
    await expect(panel.locator(".rb-markdown").last()).toContainText("The follow-up");
    expect(model.prompts).toHaveLength(2);
    expect(model.prompts[1]).not.toMatch(/Previous reply|Original chat|Check duplicates/);
    const jobs = await desktop.rpc<{ thread: string }[]>({ op: "jobs" });
    expect(new Set(jobs.map((j) => j.thread)).size).toBe(2);
    writeFileSync(first, "A changed memo");
    await panel.getByText("Repeat or refine").click();
    await expect(page.getByRole("alert")).toContainText(/changed|newer|match/i);
    expect(model.prompts).toHaveLength(2);
    for (const prompt of model.prompts) {
      expect(prompt).toContain("Excerpt");
      expect(prompt).toContain("Sales.csv");
      expect(prompt).toContain("West");
      expect(prompt).not.toMatch(/Private note|unshared|Contact/);
    }
  } finally {
    model.stop();
  }
});

test("reviewing a new Word draft inserts separate editable paragraphs and leaves the original alone", async ({
  desktop,
  page,
}) => {
  const value = "June report\nGrowth exceeded the plan by 4%.";
  const model = await localModel((n) =>
    n === 1
      ? {
          action: "propose",
          source: 1,
          changes: [{ type: "appendText", value }],
        }
      : { answer: "Draft ready to review." },
  );
  try {
    desktop.run(
      "providers",
      "set",
      "local",
      "--url",
      model.url,
      "--model",
      "test-model",
      "--default",
    );
    await page.reload();
    const path = desktop.file("June.docx");
    await desktop.open(path);
    const original = desktop.read(path);
    const canvas = page.locator(".document-frame .paged-editor__page").first();
    await expect(canvas).toBeVisible();
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Ask", exact: true }).click();
    const task = page.getByRole("dialog");
    const panel = page.locator(".agent-panel");
    await task.getByLabel("Task instructions").fill("Draft two short paragraphs for the report.");
    await task.getByRole("button", { name: "Run action" }).click();
    await panel.getByText("Review changes").click();
    const review = page.getByRole("dialog");
    await expect(review.getByRole("cell")).toHaveText(["End of document", "", value]);
    await expect(canvas).not.toContainText("June report");
    await review.getByText("Keep as new version").click();
    await expect(canvas).toContainText("June report");
    await expect(canvas).toContainText("Growth exceeded the plan");
    expect(desktop.read(path)).toBe(original);
    const title = canvas.getByRole("paragraph").filter({ hasText: "June report" });
    const bounds = await title.boundingBox();
    if (!bounds) throw Error("Missing title paragraph");
    await page.mouse.click(bounds.x + 8, bounds.y + bounds.height / 2);
    await page.keyboard.press("Meta+ArrowLeft");
    await page.keyboard.type("Revised ");
    await expect(canvas).toContainText("Revised June report");
    await desktop.save(true);
    expect(desktop.read(path)).toBe(original);
    expect(desktop.run("inspect", path).sections.map((s: { text: string }) => s.text)).toEqual([
      "Revised June report",
      "Growth exceeded the plan by 4%.",
    ]);
  } finally {
    model.stop();
  }
});

test("Ask selects rows, previews enrichment and analyzes pending columns before saving a copy", async ({
  desktop,
  page,
}, info) => {
  const original = "Company,Country,Product\nAlder,DE,Bread\nOrbit,GB,Meters\nLinden,DE,Flour\n";
  const sql = "SELECT _row FROM data WHERE Country = 'DE' ORDER BY _row";
  const model = await localModel((_, prompt) => {
    if (prompt.includes("Fill these fields:"))
      return { values: { Industry: "Food" }, sources: ["Product column"] };
    const step = prompt.split("Previous action:").length;
    if (prompt.includes("User request: Verify pending totals"))
      return step === 1
        ? {
            action: "rowbin_query",
            sql: "SELECT count(Industry) AS classified FROM data",
            proposalId: "last",
          }
        : { answer: "Verified the two proposed values." };
    if (step === 1) return { action: "rowbin_query", selectFor: 1, sql };
    if (step === 2)
      return {
        action: "rowbin_enrich",
        source: 1,
        fields: ["Industry"],
        prompt: "Classify each company by product.",
        selectionId: prompt.match(/"selectionId":"([^"]+)"/)?.[1],
      };
    if (step === 3)
      return {
        action: "rowbin_query",
        sql: "SELECT Industry, COUNT(*) AS Companies FROM data WHERE Industry IS NOT NULL GROUP BY Industry",
        proposalId: prompt.match(/"proposalId":"([^"]+)"/)?.[1],
      };
    return { answer: "Both German companies make food. Two proposed values are ready for review." };
  });
  try {
    desktop.run(
      "providers",
      "set",
      "offline",
      "--url",
      model.url,
      "--model",
      "test-model",
      "--default",
    );
    await page.reload();
    const path = desktop.file("Suppliers.csv", original);
    await desktop.open(path);
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Ask", exact: true }).click();
    const task = page.getByRole("dialog");
    const panel = page.locator(".agent-panel");
    await task
      .getByLabel("Task instructions")
      .fill(
        "For German companies only, add Industry based on the product and count the companies in each industry.",
      );
    await task.getByRole("button", { name: "Run action" }).click();
    const preview = panel.locator(".approval");
    await expect(preview).toContainText("2 selected by SQL");
    await expect(preview).toContainText("2, 4");
    await expect(preview).toContainText("Industry");
    await expect(preview).toContainText("offline");
    await expect(preview).toContainText("test-model");
    await preview.getByText("Selection SQL").click();
    await expect(preview.locator("pre")).toHaveText(sql);
    expect(model.prompts.length).toBe(2);
    await expectDesktopAccessibility(page);
    await page.screenshot({ path: info.outputPath("enrichment-approval.png") });
    await preview.getByText("Run enrichment").click();
    await expect(panel.locator(".rb-markdown")).toContainText("Both German companies");
    await expect(panel.locator(".query-result")).toHaveCount(2);
    await expect(panel.locator(".query-result").last()).toContainText("Includes proposed columns");
    await expect(panel.locator(".query-result").last().locator("td")).toHaveText(["Food", "2"]);
    await panel.getByText(/Row sources/).click();
    await expect(panel.locator(".row-sources td")).toHaveText([
      "2",
      "Food",
      "Product column",
      "4",
      "Food",
      "Product column",
    ]);
    const rows = model.prompts.filter((p) => p.includes("Fill these fields:"));
    expect(rows.length).toBe(2);
    expect(rows.join(" ")).not.toContain("Orbit");
    await panel.getByText("Review changes").scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath("action-analysis.png") });
    // Only an explicit thread request through the API can access the prior proposal.
    const [prior] = await desktop.rpc<{ thread: string }[]>({ op: "jobs" });
    const next = await desktop.rpc<{ id: string }>({
      op: "start",
      mode: "ask",
      thread: prior.thread,
      sources: [{ path }],
      prompt: "Verify pending totals",
    });
    await expect.poll(() => desktop.run("job", next.id).status).toBe("completed");
    await panel.getByText("All activity").click();
    await panel.getByText("Verify pending totals").click();
    await expect(panel.locator(".turn .rb-markdown")).toContainText(
      "Verified the two proposed values.",
    );
    await expect(panel.locator(".turn .query-result td")).toHaveText("2");
    expect(model.prompts.filter((p) => p.includes("Fill these fields:"))).toHaveLength(2);
    await panel.getByText("All activity").click();
    await panel.locator(".job-item").filter({ hasText: "For German companies only" }).click();
    await panel.getByText("Review changes").click();
    const review = page.getByRole("dialog");
    await expect(review.getByRole("cell")).toHaveText([
      "D1",
      "",
      "Industry",
      "D2",
      "",
      "Food",
      "D4",
      "",
      "Food",
    ]);
    await expectDesktopAccessibility(page);
    await page.screenshot({ path: info.outputPath("review.png") });
    desktop.saveTo = path;
    await review.getByText("Save a copy").click();
    await expect(review.getByRole("alert")).toContainText("new file name");
    desktop.saveTo = join(desktop.home, "Classified.csv");
    await review.getByText("Save a copy").click();
    await expect(page.locator(".file-tab.active")).toContainText("Classified.csv");
    expect(desktop.read(path)).toBe(original);
    expect(desktop.read(desktop.saveTo)).toContain("Alder,DE,Bread,Food");
    expect(desktop.read(desktop.saveTo)).not.toContain("Meters,Food");
    expect(desktop.run("status", path).localVersion).toBeNull();
  } finally {
    model.stop();
  }
});
