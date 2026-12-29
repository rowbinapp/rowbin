import { copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "../../fixtures/desktop";
import { localModel } from "./model";

test("a removed provider leaves a repeat draft intact and requires an explicit replacement", async ({
  desktop,
  page,
}) => {
  const model = await localModel(() => ({ answer: "Finished" }));
  try {
    const file = desktop.file("Notes.txt", "An earlier draft.");
    desktop.run(
      "providers",
      "set",
      "retired",
      "--url",
      model.url,
      "--model",
      "former",
      "--default",
    );
    const { id } = desktop.run("--detach", "ask", "Check the notes", "--file", file);
    await expect.poll(() => desktop.run("job", id).status).toBe("completed");
    desktop.run(
      "providers",
      "set",
      "active",
      "--url",
      model.url,
      "--model",
      "current",
      "--default",
    );
    desktop.run("providers", "remove", "retired");
    await page.reload();
    await page.getByRole("button", { name: "Agent Activity", exact: true }).click();
    const activity = page.locator(".agent-panel");
    await activity.getByText("Check the notes", { exact: true }).click();
    await activity.getByText("Repeat or refine", { exact: true }).click();
    const form = page.getByRole("dialog");
    const picker = form.getByRole("button", { name: /Choose model/ });
    await expect(form.getByLabel("Task instructions")).toHaveValue("Check the notes");
    await expect(picker).toContainText("retired");
    await expect(picker).toContainText("Unavailable");
    await expect(form.getByRole("button", { name: "Run action" })).toBeDisabled();
    await picker.click();
    await form.getByRole("button", { name: "Manage providers" }).click();
    await page
      .getByRole("dialog", { name: "Settings" })
      .getByRole("button", { name: "Close dialog" })
      .click();
    await expect(form.getByLabel("Task instructions")).toHaveValue("Check the notes");
    await expect(form.getByRole("button", { name: "Run action" })).toBeDisabled();
    await picker.click();
    await form.getByRole("option", { name: /current/ }).click();
    await expect(picker).toContainText("active");
    await expect(form.getByRole("button", { name: "Run action" })).toBeEnabled();
    expect(model.prompts).toHaveLength(1);
  } finally {
    model.stop();
  }
});

test("PDF and legacy templates reuse pinned pages while OCR and SQL remain local", async ({
  desktop,
  page,
}) => {
  const file = join(desktop.home, "Report.pdf");
  copyFileSync(resolve("./desktop/tests/fixtures/reader.pdf"), file);
  const pdf = {
    context: "pdf",
    action: "ask",
    instructions: "Cite each printed page number.",
    name: "Read pages",
  };
  await desktop.rpc({
    op: "setSettings",
    name: "templates",
    value: [
      pdf,
      { ...pdf, name: "Text task", context: "document" },
      {
        ...pdf,
        name: "Common task",
        instructions: "Cite the source.",
        context: "any",
        action: "any",
      },
    ],
  });
  await desktop.open(file);
  const dialog = page.getByRole("dialog");
  await page.locator(".pdf-reader").getByLabel("Choose page range").click();
  await dialog.getByLabel("Pages", { exact: true }).fill("2:3");
  await dialog.getByRole("button", { name: "Pin pages" }).click();
  const trigger = dialog.getByRole("button", { name: "Templates", exact: true });
  await trigger.click();
  await expect(dialog.getByRole("button", { name: /Common task/ })).toBeVisible();
  await expect(dialog.getByRole("button", { name: /Text task/ })).toHaveCount(0);
  await dialog.getByRole("button", { name: /Read pages/ }).click();
  await dialog.getByRole("button", { name: "Apply template" }).click();
  await expect(dialog.getByLabel("Task instructions")).toHaveValue(pdf.instructions);
  await expect(dialog.locator(".pick-range")).toContainText("2:3");
  await dialog.getByRole("button", { name: "Actions", exact: true }).click();
  await dialog.getByRole("button", { name: "SQL editor" }).click();
  await expect(dialog.getByLabel("SQL statement")).toBeVisible();
  await expect(trigger).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: /Choose model/ })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Actions", exact: true }).click();
  await dialog.getByRole("button", { name: "OCR", exact: true }).click();
  await expect(dialog.getByLabel("Pages", { exact: true })).toHaveValue("2:3");
  await expect(trigger).toHaveCount(0);
});

test("saving project extraction fields excludes the project and updates the current MCP preview", async ({
  desktop,
  page,
}, info) => {
  desktop.file("Notes.md", "Confidential project notes");
  const p = desktop.run("project", "create", "Travel records", "--root", desktop.home, "--wait");
  await desktop.rpc({
    op: "shareSave",
    client: "custom",
    root: desktop.home,
    projects: [p.id],
    policy: { projectWrite: "ask" },
  });
  await page.reload();
  await page.locator(".project-line").getByText(p.name).click();
  await page.getByLabel("Project pages").getByText("Register").click();
  await page.keyboard.press("Meta+j");
  const form = page.getByRole("dialog");
  await form.getByRole("button", { name: "Extract fields", exact: true }).click();
  await form.getByLabel("Fields", { exact: true }).fill("Vendor,  Total");
  await form.getByLabel("Task instructions").fill("Quote each receipt.");
  const trigger = form.getByRole("button", { name: "Templates", exact: true });
  await trigger.click();
  await form.getByRole("button", { name: "Save as template" }).click();
  await form.getByLabel("Template name").fill("Receipt fields");
  await page.screenshot({ path: info.outputPath("save-template.png") });
  await form.getByRole("button", { name: "Save template" }).click();
  await expect(form.getByLabel("Template name")).toHaveCount(0);
  expect(desktop.run("templates", "show", "Receipt fields")).toEqual({
    context: "project",
    action: "extract",
    name: "Receipt fields",
    fields: ["Vendor", "Total"],
    instructions: "Quote each receipt.",
    enabled: true,
  });
  await form.getByLabel("Fields", { exact: true }).fill("Travel date");
  await form.getByLabel("Task instructions").fill("Just the date");
  await trigger.click();
  await form.getByRole("button", { name: /Receipt fields/ }).click();
  await form.getByRole("button", { name: "Apply template" }).click();
  await expect(form.getByLabel("Fields", { exact: true })).toHaveValue("Vendor, Total");
  await expect(form.locator(".task-references pre")).toContainText("Quote each receipt.");
  await expect(form.locator(".task-references pre")).toContainText("Vendor, Total");
  await expect(form.locator(".task-references pre")).not.toContainText("Travel date");
  await expect(form.locator(".task-references pre")).not.toContainText("Confidential");
  expect(
    desktop.run("jobs").filter((job: { mode: string }) => job.mode === "projectExtract"),
  ).toEqual([]);
});
