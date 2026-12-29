import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { rpc } from "./bridge";
import { endpoint, workspace } from "./service";

const audit = {
  name: "Quarterly check",
  description: "Reconcile sales",
  action: "ask",
  context: "table",
  enabled: true,
  instructions: "Compare net receipts by quarter and cite source rows.",
};
const fields = {
  name: "Classify products",
  action: "enrich",
  context: "table",
  fields: ["Type", "Brand"],
  instructions: "Use the product code.",
};

test("template settings, CLI and restart preserve compatible tasks without capturing their inputs", async () => {
  await using w = await workspace();
  expect(await w.run("templates", "list")).toEqual([]);
  await w.configure("templates", [audit, fields, { ...audit, name: "Paused", enabled: false }]);
  const { templates } = await w.run("settings");
  expect(templates).toHaveLength(3);
  expect(await w.run("providers", "list")).not.toHaveProperty("templates");
  expect(templates[1]).toMatchObject({ ...fields, enabled: true });
  expect((await w.run("templates", "list")).map((t: { name: string }) => t.name)).toEqual([
    audit.name,
    fields.name,
    "Paused",
  ]);
  expect(JSON.stringify(await w.run("templates", "list"))).not.toContain(audit.instructions);
  await w.restart();
  expect(await w.run("templates", "show", audit.name)).toMatchObject(audit);
  await expect(w.run("templates", "show", "Missing")).rejects.toThrow("Unknown template");
  const revised = [{ ...audit, name: "New" }];
  await rpc(w.home, { op: "setSettings", name: "templates", value: revised, previous: templates });
  await expect(
    rpc(w.home, { op: "setSettings", name: "templates", value: [], previous: templates }),
  ).rejects.toThrow("changed");
  expect((await w.run("settings")).templates[0].name).toBe("New");
  await w.configure("templates", []);
  await w.restart();
  expect(await w.run("templates", "list")).toEqual([]);
});

test("broker rejects duplicate names, invalid contexts, private scope data and incompatible field lists atomically", async () => {
  await using w = await workspace();
  await w.configure("templates", [audit]);
  for (const invalid of [
    [audit, audit],
    [{ ...audit, name: "  " }],
    [{ ...audit, instructions: "  " }],
    [{ ...audit, context: "remote" }],
    [{ ...audit, action: "sql" }],
    [{ ...audit, action: "transform", context: "pdf" }],
    [{ ...audit, provider: "custom" }],
    [{ ...audit, path: "/tmp/Sales.csv" }],
    [{ ...audit, fields: ["Sales"] }],
    [{ ...fields, fields: ["Type", "Type"] }],
    [{ ...fields, fields: [""] }],
    [{ ...fields, fields: ["A,B"] }],
    [{ ...fields, fields: [], instructions: "" }],
  ])
    await expect(w.configure("templates", invalid)).rejects.toThrow();
  expect(await w.run("templates", "show", audit.name)).toMatchObject(audit);
});

test("CLI expands a local template once, freezes its instructions and enforces source and action compatibility", async () => {
  await using w = await workspace();
  using model = endpoint(() => JSON.stringify({ answer: "Checked." }));
  const file = w.file("Sales.csv", "Quarter,USD\nQ1,43\n");
  const note = w.file("Note.md", "Hello");
  await w.run("providers", "set", "sample", "--model", "unit", "--url", model.url, "--default");
  await w.configure("templates", [
    audit,
    fields,
    { ...audit, name: "Off", enabled: false },
    { ...audit, name: "Compare", action: "compare" },
  ]);
  for (const args of [
    ["ask", "--file", note, "--template", audit.name],
    ["ask", "--file", file, "--template", "Off"],
    ["ask", "--file", file, "--template", "Compare"],
    ["ask", "--file", file, "--template", fields.name],
    ["ask", "--file", file, "--template", audit.name, "--skill", "Data analyst"],
    ["enrich", file, "--template", audit.name, "--preview"],
    ["ask", "--template", audit.name],
  ])
    await expect(w.run(...args)).rejects.toThrow();
  expect(model.prompts).toHaveLength(0);
  const { id } = await w.run("--detach", "ask", "--file", file, "--template", audit.name);
  const job = await w.status(id, "completed");
  expect(job.request.prompt).toBe(audit.instructions);
  expect(job.request.intent).toBe("ask");
  expect(model.prompts[0].split(audit.instructions)).toHaveLength(2);
  // A template must pause for review even if a script omits --preview.
  const preview = await w.run("--detach", "enrich", file, "--template", fields.name);
  const pending = await w.status(preview.id, "waiting");
  expect(pending.request.fields).toEqual(fields.fields);
  expect(pending.request.prompt).toBe(fields.instructions);
  await w.configure("templates", []);
  expect((await w.run("job", id)).request.prompt).toBe(audit.instructions);
  expect(model.prompts).toHaveLength(1);
}, 15000);

test("local legacy instructions survive restart and old flags without giving an MCP share access", async () => {
  await using w = await workspace();
  const file = w.file("Sales.csv", "Name,Amount\nBooks,50\n");
  const legacy = {
    name: "Inventory",
    description: "Sales checks",
    enabled: true,
    instructions: "My private instructions",
  };
  await w.configure("skills", [legacy, { ...legacy, enabled: false, name: "Disabled" }]);
  await w.restart();
  expect((await w.run("settings")).templates).toMatchObject([
    { ...legacy, action: "any", context: "any" },
    { name: "Disabled", enabled: false },
  ]);
  using model = endpoint(() => JSON.stringify({ answer: "Checked." }));
  await w.run("providers", "set", "sample", "--model", "unit", "--url", model.url, "--default");
  await w.run("ask", "Check", "--file", file, "--skill", "Inventory");
  expect(model.prompts[0]).toContain(legacy.instructions);
  await w.run("ask", "Check", "--file", file, "--skill", "Data analyst");
  expect(model.prompts[1]).toContain("schema");
  await expect(w.run("ask", "Check", "--file", file, "--skill", "Disabled")).rejects.toThrow();
  const g = await rpc(w.home, {
    op: "shareSave",
    root: w.home,
    client: "custom",
    policy: { inference: "allow", enrich: "allow" },
  });
  const catalog = JSON.stringify(await rpc(w.home, { op: "shareCatalog", id: g.id }));
  expect(catalog).not.toMatch(/"skill"|"template"|Inventory|private instructions/);
  for (const key of ["skill", "template", "skillInstructions"]) {
    for (const tool of ["rowbin_ask", "rowbin_enrich"])
      await expect(
        rpc(w.home, {
          op: "shareCall",
          id: g.id,
          tool,
          arguments: {
            path: "Sales.csv",
            prompt: "Check",
            ...(tool.endsWith("enrich") ? { fields: ["Color"] } : {}),
            [key]: legacy.name,
          },
        }),
      ).rejects.toThrow();
  }
  expect(model.prompts).toHaveLength(2);
  expect(await rpc(w.home, { op: "shareLog" })).toEqual([]);
}, 15000);

test("project templates bind reviewed fields, allow explicit overrides and never skip the preview", async () => {
  await using w = await workspace();
  const dir = join(w.home, "Receipts");
  mkdirSync(dir);
  w.file("Receipts/April.md", "Vendor Rose Books. Total 229");
  const { id } = await w.run("project", "create", "Receipts", "--root", dir, "--wait");
  using model = endpoint(() => JSON.stringify({ answer: "Checked." }));
  await w.run("providers", "set", "local", "--url", model.url, "--model", "unit", "--default");
  const projectAsk = { ...audit, context: "project" };
  const extract = {
    ...fields,
    name: "Extract receipt",
    context: "project",
    action: "extract",
    fields: ["Vendor", "Amount"],
    instructions: "Include taxes.",
  };
  const enrich = { ...extract, name: "Enrich receipt", action: "enrich" };
  await w.configure("templates", [projectAsk, extract, enrich, fields]);
  await expect(w.run("project", "extract", id, "--template", fields.name)).rejects.toThrow(
    "context",
  );
  await expect(w.run("project", "ask", id, "--template", extract.name)).rejects.toThrow("command");
  const job = await w.run("project", "extract", id, "--template", extract.name);
  expect(job.approval.action).toMatchObject({
    prompt: extract.instructions,
    fields: [{ label: "Vendor" }, { label: "Amount" }],
    requests: 1,
  });
  const other = await w.run(
    "project",
    "enrich",
    id,
    "In EUR",
    "--fields",
    '["Total"]',
    "--template",
    enrich.name,
  );
  expect(other.approval.action).toMatchObject({
    prompt: `${extract.instructions}\n\nIn EUR`,
    fields: [{ label: "Total" }],
    enrich: true,
  });
  expect(model.prompts).toEqual([]);
  expect((await w.run("project", "show", id)).layout.fields).toEqual([]);
  const ask = await w.run("project", "ask", id, "--template", projectAsk.name);
  expect(ask.status).toBe("completed");
  expect(model.prompts[0].split(projectAsk.instructions)).toHaveLength(2);
}, 15000);
