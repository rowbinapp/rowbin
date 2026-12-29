import { expect, expectDesktopAccessibility, test } from "../../fixtures/desktop";

test("activity shows immediate MCP reads and reviews the requested edit in the inbox", async ({
  desktop,
  page,
}, info) => {
  const path = desktop.file("Journal.md", "# Revenue\n");
  const grant = await desktop.rpc<{ id: string }>({
    op: "shareSave",
    root: desktop.home,
    client: "custom",
  });
  const call = (action: string, args: object) =>
    desktop.rpc<{ revision: string; id: string }>({
      op: "shareCall",
      id: grant.id,
      tool: `rowbin_${action}`,
      arguments: args,
    });
  await desktop.open(path);
  const { revision } = await call("inspect", { path: "Journal.md" });
  const { id } = await call("edit", {
    path: "Journal.md",
    revision,
    changes: [{ type: "appendText", value: "Reviewed by finance" }],
  });
  await page
    .getByRole("button", { name: /Review inbox/ })
    .first()
    .click();
  await page
    .getByRole("main")
    .getByRole("button", { name: /Journal.md/ })
    .click();
  const panel = page.getByRole("complementary", { name: "Agent Activity" });
  await expect(panel).toContainText("Reviewed by finance");
  await expect(panel).toContainText("Other MCP client");
  await page.screenshot({ path: info.outputPath("mcp-review.png") });
  await panel.locator(".approval .primary").click();
  await expect.poll(() => desktop.run("job", id).status).toBe("completed");
  await panel.getByText("All activity", { exact: true }).click();
  await expect(panel.locator(".mcp-call")).toContainText("inspect");
  await expect(panel.locator(".job-item")).toHaveCount(1);
  await expect(page.getByText("Needs review", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("main")).toContainText("All caught up");
  await expect(panel).toContainText("Journal.md");
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("agent-activity.png") });
  await page.getByRole("button", { name: "Journal.md", exact: true }).first().click();
  await expect(page.locator(".cm-content")).toContainText("Reviewed by finance");
  expect(desktop.read(path)).toBe("# Revenue\n");
});

test("copy task captures the active selection without sharing raw text or starting a job", async ({
  desktop,
  page,
}, info) => {
  const path = desktop.file("Report.md", "Confidential first line\nPrivate second line\n");
  await desktop.open(path);
  const grant = await desktop.rpc<{ id: string; name: string }>({
    op: "shareSave",
    root: desktop.home,
    client: "custom",
  });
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
  const editor = page.locator(".cm-content");
  await editor.focus();
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Shift+End");
  await expect(page.locator(".status-bar")).toContainText("23 selected");
  await page.keyboard.press("Meta+j");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Summarize" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("actions.png") });
  await dialog.getByRole("button", { name: "Summarize" }).click();
  await expect(dialog).toContainText("23 characters");
  await dialog.getByLabel("Task instructions").fill("Identify the key points.");
  const copy = dialog.getByRole("button", { name: "Copy task", exact: true });
  await expect(copy).toBeEnabled();
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("copy-task.png") });
  await copy.click();
  const value = () => page.evaluate(() => document.body.dataset.copied || "");
  await expect.poll(value).toContain("Identify the key points.");
  const text = await value();
  for (const piece of [
    grant.name,
    "Report.md",
    "rowbin_inspect",
    '"range":"1"',
    '"lastCharacter":23',
  ])
    expect(text).toContain(piece);
  for (const hidden of ["Confidential", "Private", desktop.home, grant.id])
    expect(text).not.toContain(hidden);
  expect(await desktop.rpc({ op: "jobs" })).toHaveLength(0);
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  await dialog.getByRole("button", { name: "Ask", exact: true }).click();
  await dialog.getByLabel("Task instructions").fill("What changed?");
  await expect(copy).toBeEnabled();
  await desktop.rpc({ op: "shareRemove", id: grant.id });
  await copy.click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  expect(await value()).toEqual(text);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+j");
  await dialog.getByRole("button", { name: "Transform" }).click();
  await dialog.getByLabel("Task instructions").fill("Make the first line a heading.");
  await expect(copy).toBeDisabled();
  await dialog.getByRole("button", { name: "Manage MCP access" }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toContainText("MCP access");
  await desktop.rpc({ op: "shareSave", client: "custom", root: desktop.home });
  await page.keyboard.press("Escape");
  await expect(dialog.getByLabel("Task instructions")).toHaveValue(
    "Make the first line a heading.",
  );
  await expect(copy).toBeEnabled();
  await copy.click();
  await expect.poll(value).toContain("rowbin_propose");
  expect(await desktop.rpc({ op: "jobs" })).toHaveLength(0);
});

test("a provider-free project handoff uses a saved view and reviews the MCP suggestion separately", async ({
  desktop,
  page,
}, info) => {
  desktop.file("Meeting.md", "Confidential meeting note");
  desktop.file("Private.txt", "Exclude this");
  const p = desktop.run("project", "create", "Internal board", "--root", desktop.home, "--wait");
  desktop.run(
    "project",
    "layout",
    p.id,
    JSON.stringify({
      views: [{ id: "notes", name: "Notes", filters: [{ field: "kind", op: "is", value: "md" }] }],
    }),
    "--version",
    String(p.version),
  );
  const g = await desktop.rpc<{ id: string }>({
    op: "shareSave",
    root: desktop.home,
    client: "custom",
    projects: [p.id],
    policy: { inference: "deny", projectWrite: "ask" },
  });
  const invoke = (tool: string, args: object) =>
    desktop.rpc<{ id: string; version: number; epoch: number; items: { name: string }[] }>({
      op: "shareCall",
      id: g.id,
      tool: `rowbin_project${tool}`,
      arguments: { project: p.id, ...args },
    });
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
  await page.locator(".project-line").getByText(p.name).click();
  await page.getByLabel("Project pages").getByText("Register").click();
  const chooser = page.getByLabel("Register view");
  await expect(chooser).toBeVisible();
  // A slow project reload must not make Actions capture the previous view.
  const request = desktop.rpc;
  const pending = Promise.withResolvers<void>();
  desktop.rpc = async <T>(message: Record<string, unknown>) => {
    if (message.op === "project" && message.action === "get") await pending.promise;
    return request<T>(message);
  };
  const task = page.getByRole("dialog");
  try {
    await chooser.selectOption("notes");
    await page.keyboard.press("Meta+j");
    await expect(task).toBeVisible();
  } finally {
    desktop.rpc = request;
    pending.resolve();
  }
  await expect(task).toContainText("Notes");
  await task.getByRole("button", { name: "Create view", exact: true }).click();
  await task.getByLabel("Task instructions").fill("Group these notes by file type.");
  await task.getByRole("button", { name: "Copy task" }).click();
  await expect(task).toHaveCount(0);
  const copied = await page.evaluate(() => document.body.dataset.copied || "");
  expect(copied).toContain("rowbin_project_create_view");
  for (const text of [p.name, "Confidential", "Private.txt", desktop.home])
    expect(copied).not.toContain(text);
  const ref = JSON.parse(copied.split("\n").at(-1) ?? "{}");
  expect(ref).toMatchObject({ view: "notes", project: p.id });
  expect(await desktop.rpc({ op: "jobs" })).toEqual([]);
  const current = await invoke("", {});
  expect(ref.projectVersion).toBe(current.version);
  expect(ref.epoch).toBe(current.epoch);
  expect((await invoke("_records", { view: ref.view })).items.map((r) => r.name)).toEqual([
    "Meeting.md",
  ]);
  const job = await invoke("_create_view", {
    view: {
      name: "Notes by type",
      group: "kind",
      filters: [{ field: "kind", op: "is", value: "md" }],
    },
  });
  await page.keyboard.press("Meta+Shift+j");
  const panel = page.locator(".agent-panel");
  await panel.locator(".job-item").filter({ hasText: "Project create view" }).click();
  await expect(panel.locator(".approval")).toContainText("Notes by type");
  await panel.locator(".approval .primary").click();
  await expect.poll(() => desktop.run("job", job.id).status).toBe("completed");
  await panel.getByText("Review suggestion", { exact: true }).click();
  await expect(task).toContainText("Meeting.md");
  await expect(task).not.toContainText("Private.txt");
  await page.screenshot({ path: info.outputPath("mcp-project-review.png") });
  await task.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(page.getByLabel("Register view").locator("option:checked")).toHaveText(
    "Notes by type",
  );
  await expect(panel).toContainText("Suggestion handled");
  expect(desktop.run("project", "show", p.id).layout.views).toHaveLength(2);
});

test("comparison includes only selected files on one grant and keeps the workbook sheet", async ({
  page,
  desktop,
}, info) => {
  const memo = desktop.file("Memo.txt", "Review first quarter");
  const book = desktop.file("Totals.xlsx");
  const proposal = desktop.run(
    "propose",
    book,
    "--changes",
    JSON.stringify([{ type: "setCell", cell: "A1", value: "Private ledger" }]),
  );
  desktop.run("apply", proposal.id);
  const csv = desktop.file("Sales.csv", "Code,Sales\nWest,83\nEast,19\n");
  await desktop.open(memo, book);
  await desktop.open(csv);
  await desktop.rpc({
    op: "shareSave",
    client: "custom",
    root: desktop.home,
    policy: { inference: "deny" },
  });
  await page.getByRole("gridcell", { name: "B2", exact: true }).click();
  await page.keyboard.press("Meta+j");
  const task = page.getByRole("dialog");
  await expect(task.getByRole("button", { name: "Ask", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(task.getByRole("button", { name: "SQL editor" })).toBeFocused();
  await task.getByRole("button", { name: "Compare", exact: true }).click();
  const copy = task.getByRole("button", { name: "Copy task", exact: true });
  await expect(copy).toBeDisabled();
  await task.locator(".attached").getByText("Totals.xlsx", { exact: false }).click();
  await expect(copy).toBeEnabled();
  await task.getByText("Preview instructions and references").click();
  const preview = task.locator(".task-references pre");
  await expect(preview).toContainText('"range":"B2"');
  await expect(preview).toContainText('"sheet":"Sheet1"');
  await expect(preview).not.toContainText("Memo.txt");
  await expect(preview).not.toContainText("Private ledger");
  await expect(preview).not.toContainText(desktop.home);
  await expectDesktopAccessibility(page);
  await page.screenshot({ path: info.outputPath("compare.png") });
  await task.getByRole("button", { name: "B2", exact: true }).click();
  await expect(preview).not.toContainText('"range":"B2"');
  await expect(copy).toBeEnabled();
  expect(await desktop.rpc({ op: "jobs" })).toHaveLength(0);
});

test("dismissing a task during validation cancels the clipboard write and preserves the next dialog", async ({
  desktop,
  page,
}) => {
  await desktop.open(desktop.file("Draft.txt", "Private draft"));
  await desktop.rpc({ op: "shareSave", client: "custom", root: desktop.home });
  await page.keyboard.press("Meta+j");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Summarize" }).click();
  const copy = dialog.getByRole("button", { name: "Copy task" });
  await expect(copy).toBeEnabled();
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          document.body.dataset.copied = value;
        },
      },
    });
    const win = window as Window & { rowbinTest?: (req: { op: string }) => Promise<unknown> };
    const orig = win.rowbinTest;
    if (!orig) throw Error("The desktop bridge is not available.");
    win.rowbinTest = async (req) => {
      const result = await orig(req);
      if (req.op === "shareTask") {
        document.body.dataset.checking = "yes";
        await new Promise<void>((resolve) =>
          window.addEventListener("finish-check", () => resolve(), { once: true }),
        );
      }
      return result;
    };
  });
  await copy.click();
  await expect(page.locator("body")).toHaveAttribute("data-checking", "yes");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press("Meta+j");
  await expect(dialog.getByRole("button", { name: "Ask", exact: true })).toBeFocused();
  const copied = await page.evaluate(async () => {
    window.dispatchEvent(new Event("finish-check"));
    await new Promise(requestAnimationFrame);
    return document.body.dataset.copied;
  });
  expect(copied).toBeUndefined();
  await expect(dialog).toBeVisible();
  expect(await desktop.rpc({ op: "jobs" })).toEqual([]);
});

test("a workbook opened inside Compare can be included as soon as its sheet loads", async ({
  desktop,
  page,
}) => {
  await desktop.open(desktop.file("Summary.txt", "Stock levels"));
  await desktop.rpc({ op: "shareSave", client: "custom", root: desktop.home });
  await page.keyboard.press("Meta+j");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Compare" }).click();
  desktop.paths = [desktop.file("Inventory.xlsx")];
  await dialog.getByRole("button", { name: "Open more files…" }).click();
  await expect(page.locator(".file-tab.active")).toContainText("Summary.txt");
  await expect(dialog).toContainText("Inventory.xlsx · Sheet1");
  await expect(dialog.getByRole("button", { name: "Copy task" })).toBeEnabled();
  await dialog.getByText("Preview instructions and references").click();
  await expect(dialog.locator("pre")).toContainText('"sheet":"Sheet1"');
});

test("Agent Activity reaches earlier MCP reads without dropping a pending approval", async ({
  desktop,
  page,
}) => {
  desktop.file("First.txt", "Start");
  desktop.file("Later.txt", "Later");
  const grant = await desktop.rpc<{ id: string }>({
    op: "shareSave",
    root: desktop.home,
    client: "custom",
  });
  const call = (tool: string, args: object) =>
    desktop.rpc<{ revision: string }>({
      op: "shareCall",
      id: grant.id,
      tool: `rowbin_${tool}`,
      arguments: args,
    });
  const old = await call("inspect", { path: "First.txt" });
  await call("edit", {
    path: "First.txt",
    revision: old.revision,
    changes: [{ type: "appendText", value: " pending" }],
  });
  for (let i = 0; i < 100; i++) await call("inspect", { path: "Later.txt" });
  await page.keyboard.press("Meta+Shift+j");
  const panel = page.getByRole("complementary", { name: "Agent Activity" });
  await expect(panel.locator(".job-item")).toHaveCount(1);
  const reads = panel.locator(".mcp-call");
  await expect(reads).toHaveCount(100);
  await expect(reads.filter({ hasText: "First.txt" })).toHaveCount(0);
  const earlier = panel.getByRole("button", { name: "Show earlier activity" });
  await earlier.click();
  await expect(reads).toHaveCount(101);
  await expect(reads.last()).toContainText("First.txt");
  await expect(earlier).toHaveCount(0);
  await expect(panel.locator('.job-item[data-status="waiting"]')).toHaveCount(1);
});
