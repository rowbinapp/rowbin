import { expect, test } from "bun:test";
import { formatKeys, recommended, toggleTool } from "../src/workspaceFeatures";
import { rpc } from "./bridge";
import { workspace } from "./service";

test("workspace preferences belong to one profile, validate before writing and survive restart", async () => {
  await using w = await workspace();
  const current = async () => (await w.run("settings")).workspaceFeatures;
  const save = (value: unknown) =>
    rpc(w.home, { op: "setSettings", name: "workspaceFeatures", value });
  expect(await current()).toEqual({ onboarded: false });
  for (const format of formatKeys) {
    const preset = recommended(format);
    expect(await save(preset)).toEqual(preset);
  }
  const documents = recommended("documents");
  const saved = { ...documents, tools: toggleTool(documents.tools, "charts") };
  await save(saved);
  for (const invalid of [
    { onboarded: false },
    { ...saved, format: "other" },
    { ...saved, tools: { ...saved.tools, register: "yes" } },
    { ...saved, tools: { ...saved.tools, invoices: true } },
    { ...saved, tools: { ...saved.tools, extra: true } },
  ])
    await expect(save(invalid)).rejects.toThrow();
  await w.restart();
  expect(await current()).toEqual(saved);
  await using other = await workspace();
  expect((await other.run("settings")).workspaceFeatures).toEqual({ onboarded: false });
});

test("invoice starter creates a complete currency-aware layout before indexing", async () => {
  await using w = await workspace();
  const create = (starter?: string) =>
    rpc(w.home, { op: "project", action: "create", name: "Bills", roots: [w.home], starter });
  await expect(create("bad")).rejects.toThrow("Unknown project starter");
  expect(await w.run("project", "list")).toHaveLength(0);
  const project = await create("invoices");
  expect(project.version).toBe(1);
  expect(
    project.layout.fields.map((f: { label: string; type: string }) => [f.label, f.type]),
  ).toEqual([
    ["Supplier", "text"],
    ["Invoice number", "text"],
    ["Invoice date", "date"],
    ["Due date", "date"],
    ["Total", "currency"],
    ["Currency", "text"],
  ]);
  expect(project.layout.fields[4].currencyField).toBe(project.layout.fields[5].id);
  expect((await create()).layout.fields).toEqual([]);
  expect(await w.run("jobs")).toEqual([]);
});
