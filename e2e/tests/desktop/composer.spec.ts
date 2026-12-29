import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";
import { localModel } from "./model";

test("one searchable model popover scopes overrides to the current task and preserves default settings", async ({
  desktop,
  page,
}, info) => {
  const sample = await localModel(() => ({ answer: "Saved locally" }));
  try {
    desktop.run(
      "providers",
      "set",
      "finance",
      "--url",
      sample.url,
      "--model",
      "standard",
      "--default",
    );
    desktop.run("providers", "set", "analysis", "--url", sample.url, "--model", "fast");
    await page.reload();
    await desktop.open(desktop.file("Orders.csv", "Product,Cost\nPaper,18\nPens,24\n"));
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Ask", exact: true });
    await page.getByRole("button", { name: "Ask", exact: true }).click();
    const trigger = form.getByRole("button", { name: /Choose model/ });
    await expect(trigger).toContainText("standard");
    await expect(form.getByLabel("Skill", { exact: true })).toHaveCount(0);
    await expect(form.locator("select, datalist")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("composer.png") });
    await trigger.click();
    const search = form.getByRole("combobox", { name: "Search models or providers" });
    await expect(search).toBeFocused();
    await expect(form.getByRole("option", { selected: true })).toContainText("standard");
    await expectDesktopAccessibility(page);
    await form.getByRole("button", { name: "Refresh models for analysis" }).click();
    await expect(form.getByRole("option", { name: /test-model/ })).toBeVisible();
    await expect(form.getByRole("option", { name: /test-model/ })).toBeInViewport({ ratio: 0.95 });
    await page.screenshot({ path: info.outputPath("model-menu.png") });
    await search.fill("absent-id");
    await expect(form.getByText("No matching models")).toBeVisible();
    await search.fill("TEST-m");
    await page.keyboard.press("Enter");
    await expect(trigger).toContainText("analysis");
    await expect(trigger).toContainText("test-model");
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(form.getByRole("option").first()).toContainText("test-model");
    await search.fill("finance");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Escape");
    await expect(form).toBeVisible();
    await expect(search).toHaveCount(0);
    await trigger.click();
    await form.locator(".scope-line").click({ position: { x: 450, y: 10 } });
    await expect(search).toHaveCount(0);
    await trigger.click();
    await form.getByRole("button", { name: "Enter model ID" }).click();
    await form.getByLabel("Model ID", { exact: true }).fill("private/model");
    await page.keyboard.press("Enter");
    await expect(trigger).toContainText("private/model");
    await expect(trigger).toContainText("analysis");
    expect(sample.prompts).toEqual([]);
    expect(desktop.run("settings").defaultProvider).toBe("finance");
    await form.getByLabel("Task instructions").fill("Check costs");
    await form.getByRole("button", { name: "Run action" }).click();
    await expect(page.locator(".activity")).toContainText("Saved locally");
    const jobs = desktop.run("jobs");
    expect(desktop.run("job", jobs[0].id).request).toMatchObject({
      provider: "analysis",
      model: "private/model",
    });
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(trigger).toContainText("standard");
  } finally {
    sample.stop();
  }
});

test("contextual starters and private templates are editable before copying a checked MCP task", async ({
  desktop,
  page,
}, info) => {
  const path = desktop.file("Costs.csv", "Item,Amount\nBird seed,28\nFlour,39\n");
  await desktop.rpc({ op: "shareSave", root: desktop.home, client: "custom" });

  await desktop.open(path);
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  const form = page.getByRole("dialog", { name: "Ask", exact: true });
  const input = form.getByLabel("Task instructions");
  await form.getByRole("button", { name: "Check data quality" }).click();
  await expect(input).toHaveValue(/duplicate/i);
  expect(desktop.run("jobs")).toEqual([]);
  await input.fill("Find duplicate invoice IDs and cite the matching rows.");
  await form.getByRole("button", { name: "Templates", exact: true }).click();
  await form.getByRole("button", { name: "Save as template" }).click();
  await form.getByLabel("Template name").fill("Invoice review");
  await form.getByRole("button", { name: "Save template" }).click();
  await expect(form.getByLabel("Template name")).toHaveCount(0);
  await expect(input).toHaveValue(/invoice IDs/);
  const stored = desktop.run("templates", "show", "Invoice review");
  expect(stored).toMatchObject({ action: "ask", context: "table", enabled: true });
  expect(JSON.stringify(stored)).not.toMatch(/Costs|Flour|Bird seed|custom|rowbin-/);
  await page.keyboard.press("Escape");
  await page.reload();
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
  await desktop.open(desktop.file("Next.csv", "Item,Amount\nPRIVATE,3\n"));
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await form.getByRole("button", { name: "Templates", exact: true }).click();
  await form.getByLabel("Search templates").fill("invo");
  await form.getByRole("button", { name: /Invoice review/ }).click();
  await expect(form.getByText(stored.instructions)).toBeVisible();
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("template-preview.png") });
  await form.getByRole("button", { name: "Apply template" }).click();
  await expect(input).toHaveValue(stored.instructions);
  await input.fill("Check this week's invoice IDs only.");
  await form.getByText("Preview instructions and references").click();
  await expect(form.locator(".task-references pre")).toContainText("this week's");
  await form.getByRole("button", { name: "Copy task", exact: true }).click();
  await expect.poll(() => page.evaluate(() => document.body.dataset.copied)).toContain("Next.csv");
  const copied = await page.evaluate(() => document.body.dataset.copied);
  expect(copied).toContain("this week's");
  expect(copied).not.toMatch(/Invoice review|Costs|PRIVATE|matching rows/);
  expect(desktop.run("templates", "show", "Invoice review").instructions).toBe(stored.instructions);
  expect(desktop.run("jobs")).toEqual([]);
});

test("template library edits, duplicates, disables, applies fields and deletes without running a task", async ({
  desktop,
  page,
}, info) => {
  await desktop.open(desktop.file("Sales.csv", "Product,Price\nNotebook,104\n"));
  await page.getByRole("button", { name: /Settings/ }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "Templates", exact: true }).click();
  await expect(settings.getByText("Skills", { exact: true })).toHaveCount(0);
  await settings.getByRole("button", { name: "New template" }).click();
  await settings.getByLabel("Template name").fill("Stock check");
  await settings.getByLabel("Context", { exact: true }).selectOption("table");
  await settings.getByLabel("Action", { exact: true }).selectOption("enrich");
  await settings.getByLabel("Field names").fill("Maker, Availability");
  await settings.getByLabel("Instructions", { exact: true }).fill("Cite the supplier.");
  await settings.getByRole("button", { name: "Save template" }).click();
  await settings.getByRole("button", { name: "Duplicate Stock check" }).click();
  await settings.getByLabel("Template name").fill("Alternate");
  await settings.getByLabel("Enabled").uncheck();
  await settings.getByRole("button", { name: "Save template" }).click();
  await settings.getByRole("button", { name: "Edit Stock check" }).click();
  await settings.getByLabel("Description", { exact: true }).fill("Use for monthly inventory");
  await settings.getByRole("button", { name: "Save template" }).click();
  await expect(settings.getByText("Use for monthly inventory")).toBeVisible();
  await expect(settings.getByText("Disabled")).toBeVisible();
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("templates.png") });
  await settings.getByRole("button", { name: "Delete Alternate" }).click();
  await page.getByRole("button", { name: "Delete template", exact: true }).click();
  await expect(settings.getByText("Alternate", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  const form = page.getByRole("dialog");
  await form.getByRole("button", { name: "Templates", exact: true }).click();
  await expect(form.getByLabel("Search templates")).toBeVisible();
  await expect(form.getByText("Stock check")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  await page.getByRole("button", { name: "Enrich table", exact: true }).click();
  await form.getByRole("button", { name: "Templates", exact: true }).click();
  await form.getByRole("button", { name: /Stock check/ }).click();
  await form.getByRole("button", { name: "Apply template" }).click();
  await expect(form.getByLabel("New columns")).toHaveValue("Maker, Availability");
  await expect(form.getByLabel("Task instructions")).toHaveValue("Cite the supplier.");
  expect(desktop.run("jobs")).toEqual([]);
});

test("a stale template editor cannot overwrite CLI changes and both pickers read the updated library", async ({
  desktop,
  page,
}) => {
  const entry = {
    name: "Reconcile",
    action: "ask",
    context: "table",
    instructions: "Check net total",
  };
  const configure = (items: object[]) =>
    desktop.run(
      "configure",
      "templates",
      "--from",
      desktop.file("templates.json", JSON.stringify(items)),
    );
  configure([entry]);
  await page.reload();
  await desktop.open(desktop.file("Ledger.csv", "Name,Amount\nPaper,21\n"));
  await page.getByRole("button", { name: /Settings/ }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "Templates", exact: true }).click();
  await settings.getByRole("button", { name: "Edit Reconcile" }).click();
  await settings.getByLabel("Instructions", { exact: true }).fill("My local draft");
  const revised = { ...entry, name: "Revised", instructions: "Current CLI version" };
  configure([revised]);
  await settings.getByRole("button", { name: "Save template" }).click();
  await expect(settings.getByRole("alert")).toContainText("Templates changed");
  await expect(settings.getByLabel("Instructions", { exact: true })).toHaveValue("My local draft");
  await settings.getByRole("button", { name: "Back to templates" }).click();
  await expect(settings.getByRole("button", { name: "Edit Revised" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  const form = page.getByRole("dialog", { name: "Ask", exact: true });
  configure([
    { ...entry, instructions: "Cite the latest source" },
    { ...revised, enabled: false },
  ]);
  await form.getByRole("button", { name: "Templates", exact: true }).click();
  await expect(form.getByRole("button", { name: /Reconcile/ })).toBeVisible();
  await expect(form.getByRole("button", { name: /Revised/ })).toHaveCount(0);
  await form.getByLabel("Search templates").press("Enter");
  await expect(form.getByRole("button", { name: "Apply template" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(form.getByLabel("Task instructions")).toHaveValue("Cite the latest source");
  expect(desktop.run("jobs")).toEqual([]);
});

test("on-demand model discovery handles a closed menu, failures, retry, keyboard selection and caching in a small window", async ({
  desktop,
  page,
}, info) => {
  const model = await localModel();
  let release = () => {};
  try {
    await page.setViewportSize({ width: 770, height: 510 });
    desktop.run(
      "providers",
      "set",
      "local",
      "--url",
      model.url,
      "--model",
      "local-base",
      "--default",
    );
    await page.reload();
    await desktop.open(desktop.file("Letter.md", "# Welcome"));
    const request = desktop.rpc;
    let calls = 0;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    desktop.rpc = async <T>(message: Record<string, unknown>) => {
      if (message.op === "providerModels") {
        calls++;
        if (calls === 1) {
          await pending;
          return ["late-response"] as T;
        }
        if (calls === 2) throw Error("My connection is offline");
      }
      return request<T>(message);
    };
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("button", { name: "Ask", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Ask", exact: true });
    await expect(form.getByRole("button", { name: "Suggest fields" })).toHaveCount(0);
    const trigger = form.getByRole("button", { name: /Choose model/ });
    const search = form.getByRole("combobox", { name: "Search models or providers" });
    const refresh = form.getByRole("button", { name: "Refresh models for local" });
    await trigger.click();
    await expect(search).toBeFocused();
    expect(calls).toBe(0);
    await refresh.click();
    await expect(refresh).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await trigger.click();
    release();
    await refresh.click();
    await expect(form.getByRole("alert")).toContainText("offline");
    await expect(form.getByRole("option", { name: /local-base/ })).toBeVisible();
    await refresh.click();
    const option = form.getByRole("option", { name: /test-model/ });
    await expect(option).toBeVisible();
    await expect(form.getByRole("alert")).toHaveCount(0);
    await expect(form.getByText("late-response")).toHaveCount(0);
    await search.fill("local");
    await search.press("ArrowDown");
    await expect(search).toHaveAttribute(
      "aria-activedescendant",
      (await option.getAttribute("id")) ?? "missing",
    );
    await page.screenshot({ path: info.outputPath("compact-models.png") });
    await search.press("Enter");
    await expect(trigger).toContainText("test-model");
    await trigger.click();
    await expect(form.getByRole("option", { name: /local-base/ })).toBeVisible();
    await expect(form.getByText("late-response")).toHaveCount(0);
    await expect(form.getByRole("option", { selected: true })).toContainText("test-model");
    await expect(form.getByRole("region", { name: "Model chooser" })).toBeInViewport({
      ratio: 0.99,
    });
    await page.keyboard.press("Escape");
    await trigger.click();
    await form.getByRole("button", { name: "Enter model ID" }).click();
    await expect(form.getByLabel("Model ID", { exact: true })).toBeFocused();
    await form.getByRole("button", { name: "Back", exact: true }).click();
    await expect(search).toBeFocused();
    await search.press("Shift+Tab");
    await expect(search).toHaveCount(0);
    expect(calls).toBe(3);
    expect(model.prompts).toEqual([]);
  } finally {
    release();
    model.stop();
  }
});

test("identically labelled profiles remain distinguishable with the same model and manual IDs", async ({
  desktop,
  page,
}, info) => {
  const api = await localModel();
  try {
    const model = "organization/research/long-context-private-instruct-model";
    for (const id of ["west", "east"])
      desktop.run(
        "providers",
        "set",
        id,
        "--label",
        "Gateway",
        "--url",
        api.url,
        "--model",
        model,
        ...(id === "west" ? ["--default"] : []),
      );
    await page.reload();
    await desktop.open(desktop.file("Book.csv", "Region,Orders\nLondon,4\n"));
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("button", { name: "Ask", exact: true }).click();
    const task = page.getByRole("dialog");
    const trigger = task.getByRole("button", { name: /Choose model/ });
    await expect(trigger).toHaveAccessibleName(/Gateway.*west/);
    await trigger.click();
    await expect(task.getByRole("listbox", { name: /Gateway.*east/ })).toBeVisible();
    await task.getByRole("combobox", { name: "Search models or providers" }).fill("east");
    await page.keyboard.press("Enter");
    await expect(trigger).toHaveAccessibleName(/Gateway.*east/);
    await expect(task.locator(".provider-disclosure")).toContainText("east");
    await trigger.click();
    await task.getByRole("button", { name: "Enter model ID" }).click();
    const selector = task.getByLabel("Provider for model ID");
    await expect(selector).toHaveValue("east");
    await expect(selector.locator("option:checked")).toContainText("east");
    await selector.selectOption("west");
    await task.getByLabel("Model ID", { exact: true }).fill("internal/weekly-preview");
    await page.screenshot({ path: info.outputPath("manual-model.png") });
    await task.getByRole("button", { name: "Use model" }).click();
    await expect(trigger).toHaveAccessibleName(/Gateway.*west.*weekly-preview/);
    expect(await task.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(api.prompts).toHaveLength(0);
  } finally {
    api.stop();
  }
});
