import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";
import { localModel } from "./model";

test("MCP-first setup keeps standalone history readable without a chat composer", async ({
  desktop,
  page,
}, info) => {
  const model = await localModel(() => ({ answer: "Archived response" }));
  try {
    await page.getByRole("button", { name: "Connection setup" }).click();
    await expect(page.locator(".connect-start > button").first()).toContainText(
      "Connect MCP client",
    );
    await page.screenshot({ path: info.outputPath("connection-setup.png") });
    await page.getByRole("button", { name: "Continue offline" }).click();
    await expect(page.getByRole("button", { name: "Start chat" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Assistant" })).toHaveCount(0);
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
    const first = await desktop.rpc<{ id: string; thread: string }>({
      op: "start",
      mode: "ask",
      sources: [],
      prompt: "Hello without a file",
    });
    await expect.poll(() => desktop.run("job", first.id).status).toBe("completed");
    await desktop.rpc({
      op: "start",
      mode: "ask",
      thread: first.thread,
      sources: [],
      prompt: "An earlier follow-up",
    });
    await page.reload();
    await page.keyboard.press("Meta+Shift+j");
    const panel = page.getByRole("complementary", { name: "Agent Activity" });
    await panel.getByText("Hello without a file").click();
    await expect(panel).toContainText("Archived response");
    await expect(panel.getByRole("textbox")).toHaveCount(0);
    await panel.getByText("Related requests").click();
    await panel.getByRole("button", { name: "An earlier follow-up" }).click();
    await expect(panel.locator(".request")).toHaveText("An earlier follow-up");
    await expect(panel.getByText(/Open chat|Repeat or refine/)).toHaveCount(0);
    await expectDesktopAccessibility(page);
  } finally {
    model.stop();
  }
});

test("set up, verify, customize and revoke a shared folder", async ({ page, desktop }, info) => {
  await page.getByRole("button", { name: /Connect MCP client/ }).click();
  const panel = page.getByRole("dialog");
  await panel.getByRole("button", { name: "Share folder" }).click();
  await expect(panel.getByRole("button", { name: "Refresh detection" })).toBeEnabled();
  await page.screenshot({ path: info.outputPath("mcp-access.png") });
  if (!(await panel.getByRole("checkbox", { name: "Other MCP client" }).isVisible()))
    await panel.getByText("Other agents", { exact: true }).click();
  await panel.getByRole("checkbox", { name: "Other MCP client" }).check();
  await panel.getByRole("button", { name: "Choose folder" }).click();
  await expect(panel.getByText(desktop.home, { exact: true })).toBeVisible();
  await panel.getByText(/Advanced permissions/).click();
  await panel.getByRole("combobox", { name: "Edit and keep versions" }).selectOption("allow");
  await expectDesktopAccessibility(page);
  await panel.getByRole("button", { name: "Review access" }).click();
  await expect(panel).toContainText(desktop.home);
  await panel.getByRole("button", { name: "Connect and verify" }).click();
  await expect(panel).toContainText("tools verified");
  await panel.getByRole("button", { name: "Done" }).click();
  await panel.locator("summary").filter({ hasText: "Manual setup" }).click();
  await expect(
    panel.getByRole("textbox", { name: "Configuration for Other MCP client" }),
  ).toHaveValue(/--share/);
  await panel.getByRole("button", { name: "Permissions" }).click();
  await expect(panel.getByRole("combobox", { name: "Edit and keep versions" })).toHaveValue(
    "allow",
  );
  await panel.getByRole("button", { name: "Cancel" }).click();
  await panel.getByRole("button", { name: "Revoke" }).click();
  await page.getByRole("button", { name: "Revoke", exact: true }).last().click();
  await expect(panel).toContainText("Access revoked");
});

test.describe("CLI connections in Desktop", () => {
  test.use({ isolatedAgents: true });
  test("a stale access panel cannot verify or revoke a revised connection", async ({
    desktop,
    page,
  }) => {
    desktop.run("mcp", "install", "custom", "--folder", desktop.home, "--yes");
    await page.getByRole("button", { name: /Connect MCP client/ }).click();
    const panel = page.getByRole("dialog");
    await expect(panel).toContainText(desktop.home);
    const { items } = await desktop.rpc<{ items: { id: string }[] }>({ op: "shareList" });
    await desktop.rpc({ ...items[0], op: "shareSave", policy: { export: "deny" } });
    await panel.getByRole("button", { name: "Verify" }).click();
    await expect(panel.getByRole("alert")).toContainText("connection changed");
    await panel.getByRole("button", { name: "Revoke" }).click();
    await page.getByRole("button", { name: "Revoke", exact: true }).last().click();
    await expect(panel.getByRole("alert")).toContainText("connection changed");
    expect(desktop.run("mcp", "connections")).toHaveLength(1);
  });

  test("verify, restrict and revoke the same Cursor connection", async ({ desktop, page }) => {
    const folder = join(desktop.home, "Sales reports");
    const config = join(desktop.home, ".cursor/mcp.json");
    mkdirSync(folder);
    mkdirSync(join(desktop.home, ".cursor"));
    writeFileSync(config, "{}");
    const { name } = desktop.run("mcp", "install", "cursor", "--folder", folder, "--yes");
    await page.getByRole("button", { name: /Connect MCP client/ }).click();
    const panel = page.getByRole("dialog");
    await expect(panel).toContainText(folder);
    await expect(panel.getByText("Cursor", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "Verify" }).click();
    await expect(panel.getByText("Verified", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "Permissions" }).click();
    await panel.getByRole("combobox", { name: "Export and copy" }).selectOption("deny");
    await panel.getByRole("button", { name: "Review access" }).click();
    await panel.getByRole("button", { name: "Save changes" }).click();
    await expect(panel).toContainText("Permissions saved");
    const preview = desktop.run("mcp", "install", "cursor", "--folder", folder, "--print");
    expect(preview).toMatchObject({ name, existing: true, policy: { export: "deny" } });
    await panel.getByRole("button", { name: "Revoke" }).click();
    await page.getByRole("button", { name: "Revoke", exact: true }).last().click();
    await expect(panel).toContainText("Revoked and removed");
    expect(desktop.run("mcp", "connections")).toEqual([]);
    expect(JSON.parse(desktop.read(config)).mcpServers).toEqual({});
    await panel.getByRole("button", { name: "Share folder" }).click();
    await panel.getByRole("checkbox", { name: "Cursor", exact: true }).check();
    await panel.getByRole("button", { name: "Choose folder" }).click();
    await panel.getByRole("button", { name: "Review access" }).click();
    await expect(panel).toContainText("Install for this user");
  });
});

test("connection checks and inference tests are separate actions", async ({ desktop, page }) => {
  const model = await localModel(() => ({ answer: "OK" }));
  try {
    desktop.run("providers", "set", "demo", "--url", model.url, "--model", "test-model");
    await page.reload();
    await page.getByRole("button", { name: "Connection setup" }).click();
    await page.getByRole("button", { name: /Connect AI/ }).click();
    const provider = page.getByRole("dialog").locator(".provider").filter({ hasText: "demo" });
    await provider.getByRole("button", { name: "Check connection" }).click();
    await expect(provider).toContainText("Connected");
    expect(model.prompts).toHaveLength(0);
    await provider.getByRole("button", { name: "Test inference" }).click();
    await expect(provider).toContainText("Inference succeeded");
    expect(model.prompts).toHaveLength(1);
    expect(model.prompts[0]).toContain("No files or tools");
  } finally {
    model.stop();
  }
});
