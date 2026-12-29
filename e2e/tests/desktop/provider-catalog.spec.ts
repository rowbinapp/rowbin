import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";

test("browse offline catalog, view price and capabilities, connect an API profile", async ({
  page,
  desktop,
}, info) => {
  await desktop.open(desktop.file("brief.md", "Hello"));
  await page.getByRole("button", { name: /Settings/ }).click();
  const panel = page.getByRole("dialog");
  await panel.getByText("Browse providers").click();
  await expect(panel.getByRole("button", { name: /OpenAI .*API preset/ }).first()).toBeVisible();
  await page.screenshot({ path: info.outputPath("providers.png") });
  await expectDesktopAccessibility(page);
  const input = panel.getByLabel("Search providers and models");
  await input.fill("deepseek-flash");
  await panel
    .locator(".catalog-rows")
    .getByRole("button", { name: /^DeepSeek / })
    .click();
  await expect(panel.getByText(/per 1M tokens/).first()).toBeVisible();
  await expect(panel.getByText(/context/).first()).toBeVisible();
  await page.screenshot({ path: info.outputPath("model-details.png") });
  await panel.getByRole("button", { name: "Use deepseek-flash", exact: true }).click();
  await expect(panel.getByLabel("Provider ID")).toHaveValue("deepseek");
  await expect(panel.getByLabel("API protocol")).toHaveValue("chat");
  await expect(panel.getByRole("button", { name: /Choose model/ })).toContainText("deepseek-flash");
  await expectDesktopAccessibility(page);
  await panel.getByRole("button", { name: "Save provider" }).click();
  await expect(panel.locator(".provider").filter({ hasText: "DeepSeek" })).toContainText(
    "Unchecked",
  );
  await panel.getByRole("button", { name: "Close dialog" }).click();
  const agent = page.getByRole("dialog");
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  await agent.getByRole("button", { name: "Ask", exact: true }).click();
  const menu = agent.getByRole("button", { name: /Choose model/ });
  await expect(menu).toContainText("DeepSeek");
  await menu.click();
  await expect(agent.getByRole("option", { selected: true })).toContainText("deepseek-flash");
  await expect(agent.locator(".model-meta")).toContainText("per 1M tokens");
  await page.screenshot({ path: info.outputPath("catalog-chooser.png") });
  await expectDesktopAccessibility(page);
});

test("distinguish direct, local, delegated and unverified routes", async ({ page, desktop }) => {
  await desktop.open(desktop.file("memo.txt", "Test"));
  await page.getByRole("button", { name: /Settings/ }).click();
  const dialog = page.getByRole("dialog");
  for (const [name, protocol] of [
    ["Google Gemini", "gemini"],
    ["Anthropic", "anthropic"],
    ["Ollama", "chat"],
  ]) {
    await dialog.getByText("Browse providers").click();
    await dialog
      .locator(".catalog-rows")
      .getByRole("button", { name: new RegExp(`^${name} `) })
      .first()
      .click();
    await dialog.getByText("Configure connection").click();
    await expect(dialog.getByLabel("API protocol")).toHaveValue(protocol);
    await dialog.getByRole("button", { name: "Cancel" }).click();
  }
  await dialog.getByText("Browse providers").click();
  await dialog.getByLabel("Connection type").selectOption("compatible");
  await expect(dialog.locator(".catalog-rows button").first()).toContainText("unverified");
  await dialog.getByLabel("Connection type").selectOption("opencode");
  await dialog.getByRole("button", { name: /GitHub Copilot/ }).click();
  await expect(dialog.getByText(/opencode auth login/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Configure connection" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Configure OpenCode" }).click();
  await expect(dialog.getByLabel("Executable path")).toBeVisible();
});
