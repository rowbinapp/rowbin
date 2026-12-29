import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";

function mockClient(home: string, bin: string) {
  if (process.platform === "darwin") {
    symlinkSync("/usr/bin/false", join(bin, "pi"));
    const bundle = join(home, "Applications/Claude.app/Contents");
    mkdirSync(bundle, { recursive: true });
    writeFileSync(join(bundle, "Info.plist"), "");
    return {
      id: "claude-desktop",
      label: "Claude Desktop",
      path: join(home, "Library/Application Support/Claude/claude_desktop_config.json"),
    };
  }
  // Exercise Linux CLI discovery with a Pi registration in the test profile.
  const path = join(home, ".pi/agent/mcp.json");
  writeFileSync(
    join(bin, "pi"),
    `#!${process.execPath}
const [mcp, add, name, separator, command, ...args] = process.argv.slice(2);
if (mcp !== "mcp" || add !== "add" || separator !== "--") process.exit(1);
const config = { mcpServers: { [name]: { command, args } } };
require("node:fs").writeFileSync(${JSON.stringify(path)}, JSON.stringify(config));
`,
    { mode: 0o755 },
  );
  return { id: "pi", label: "Pi", path };
}

test.use({ firstRun: true, isolatedAgents: true });
test("connect multiple agents, recover one failure and opt a project into a single share", async ({
  page,
  desktop,
}, info) => {
  const dir = join(desktop.home, ".local/bin");
  mkdirSync(dir, { recursive: true });
  for (const name of ["codex", "claude", "opencode", "agy", "grok", "code"])
    symlinkSync("/usr/bin/false", join(dir, name));
  const client = mockClient(desktop.home, dir);
  mkdirSync(dirname(client.path), { recursive: true });
  writeFileSync(client.path, "{bad");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const box = (name: string) => page.getByRole("checkbox", { name, exact: true });
  const shares = async () =>
    (
      await desktop.rpc<{ items: Array<{ projects: string[]; client: string }> }>({
        op: "shareList",
      })
    ).items;
  await page.setViewportSize({ width: 1440, height: 920 });
  await page.getByText("Invoices & bookkeeping", { exact: true }).click();
  await button("Continue").click();
  await expect(box(client.label)).toBeVisible();
  await button("Back").click();
  await expect(page.getByRole("radio", { name: "Invoices & bookkeeping" })).toBeChecked();
  await button("Continue").click();
  await expect(box("Codex")).toHaveCount(1);
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await button("Refresh detection").click();
  await box(client.label).check();
  await box("VS Code").check();
  await expect(button("Review access")).toBeDisabled();
  await page.screenshot({ path: info.outputPath("agents.png"), animations: "disabled" });
  await expectDesktopAccessibility(page);
  await button("Choose folder").click();
  await button("Review access").click();
  await expect(page.getByText("Ask first", { exact: true })).toBeVisible();
  expect(await shares()).toEqual([]);
  await page.screenshot({ path: info.outputPath("access-review.png") });
  await button("Connect and verify").click();
  await expect(button("Retry")).toBeEnabled();
  await expect(page.getByText("Manual setup required")).toBeVisible();
  expect(await shares()).toHaveLength(1);
  writeFileSync(client.path, "{}");
  await button("Retry").click();
  await expect(page.getByText("Verified", { exact: true })).toBeVisible();
  await expect(page.getByText(/Inspect the invoices in my shared folder/)).toBeVisible();
  await expectDesktopAccessibility(page);
  await page.getByRole("combobox", { name: "Try in" }).selectOption({ label: "VS Code" });
  await expect(page.getByRole("textbox", { name: "Configuration for VS Code" })).toHaveValue(
    /"servers":/,
  );
  await page.screenshot({ path: info.outputPath("agents-done.png") });
  expect(await shares()).toHaveLength(2);
  await button("Start using Rowbin").click();
  await page.keyboard.press("Meta+Shift+j");
  const panel = page.getByRole("complementary", { name: "Agent Activity" });
  await panel.getByText("Agent connections (2)").click();
  await expect(panel.locator(".activity-connections")).toContainText("Verified");
  await expect(panel.locator(".activity-connections")).toContainText("Manual setup");
  await page.keyboard.press("Meta+Shift+j");
  await button("New invoice register").click();
  await button("Choose folder").click();
  const project = page.getByRole("dialog");
  const connection = project.getByRole("checkbox", { name: new RegExp(client.label) });
  await expect(connection).not.toBeChecked();
  await connection.check();
  await project.getByRole("button", { name: "Create project" }).click();
  await expect(project).not.toBeVisible();
  const connected = await shares();
  expect(connected.find((x) => x.client === client.id)?.projects).toHaveLength(1);
  expect(connected.find((x) => x.client === "vscode")?.projects).toHaveLength(0);
  await page.reload();
  await expect(button("New invoice register")).toBeVisible();
});
test("compact workspace allows skipping the agent step with no shares", async ({
  page,
  desktop,
}, info) => {
  await page.setViewportSize({ width: 820, height: 540 });
  await page.getByText("Documents", { exact: true }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByRole("button", { name: "Refresh detection" })).toBeEnabled();
  const skip = page.getByRole("button", { name: "Skip for now" });
  await expect(skip).toBeInViewport();
  await page.screenshot({ path: info.outputPath("agents-compact.png") });
  await expectDesktopAccessibility(page);
  await skip.click();
  expect((await desktop.rpc<{ items: unknown[] }>({ op: "shareList" })).items).toEqual([]);
  await expect(page.getByRole("button", { name: "Charts", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Customize workspace" })).toBeVisible();
});
