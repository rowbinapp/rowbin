import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, workspace } from "./service";

test("version history compares, pins and restores a local copy for every editable format", async () => {
  await using w = await workspace();
  for (const ext of ["md", "txt", "csv", "tsv", "docx", "xlsx"]) {
    const file = join(w.home, `History.${ext}`);
    const table = ["csv", "tsv", "xlsx"].includes(ext);
    if (ext === "docx" || ext === "xlsx") await w.run("new", file);
    else writeFileSync(file, table ? "Name\tOrders\nNorth\t5\n" : "Intro\n");
    const bytes = readFileSync(file);
    const change = table
      ? { type: "setCell", cell: "B2", value: ext === "xlsx" ? "=2+5" : "7" }
      : { type: "appendText", value: "Draft" };
    const item = await w.run("propose", file, "--changes", JSON.stringify([change]));
    const result = await w.run("apply", item.id);
    const { active, versions } = await w.run("versions", "list", file);
    expect(active).toBe(result.version);
    expect(versions).toHaveLength(2);
    const original = versions[1].id;
    const diff = await w.run("versions", "diff", file, original, active);
    expect(diff.total).toBeGreaterThan(0);
    expect(JSON.stringify(diff.changes)).toContain(table ? "7" : "Draft");
    if (ext === "xlsx") expect(JSON.stringify(diff.changes)).toContain("2+5");
    await w.run("versions", "pin", file, original);
    await w.run("save", file);
    expect(readFileSync(file)).toEqual(bytes);
    await w.run("save", file, "--replace-original");
    const published = readFileSync(file);
    expect(published).not.toEqual(bytes);
    await w.run("versions", "restore", file, original);
    await w.restart();
    const history = await w.run("versions", "list", file);
    expect(history.versions[0].origin).toBe("restore");
    expect(history.versions.at(-1).pinned).toBe(true);
    expect((await w.run("versions", "diff", file, original)).identical).toBe(true);
    const copy = join(w.home, `Restored.${ext}`);
    await w.run("export", file, "--to", copy);
    expect(readFileSync(copy)).toEqual(bytes);
    expect(readFileSync(file)).toEqual(published);
  }
}, 60000);

test("proposal copy never overwrites and a changed original blocks replacement", async () => {
  await using w = await workspace();
  const note = w.file("Input.txt", "Before");
  const alternate = w.file("Output.txt", "Existing");
  const make = () => w.run("propose", note, "--changes", '[{"type":"appendText","value":"!"}]');
  const item = await make();
  await expect(w.run("apply", item.id, "--to", alternate)).rejects.toThrow();
  expect(readFileSync(alternate, "utf8")).toBe("Existing");
  const dest = join(w.home, "New.txt");
  await w.run("apply", item.id, "--to", dest);
  expect(readFileSync(dest, "utf8")).toBe("Before!");
  expect(readFileSync(note, "utf8")).toBe("Before");
  const local = await w.run("apply", (await make()).id);
  await expect(w.run("versions", "restore", alternate, local.version)).rejects.toThrow("not found");
  writeFileSync(note, "Someone else");
  await expect(w.run("save", note, "--replace-original")).rejects.toThrow("Conflict");
  expect(readFileSync(note, "utf8")).toBe("Someone else");
  expect((await w.run("inspect", note)).sections[0].text).toBe("Before!");
}, 15000);

test("MCP version tools are scoped and require the local user to restore and publish", async () => {
  await using w = await workspace();
  const file = w.file("Record.md", "Version one");
  const edit = await w.run("propose", file, "--changes", '[{"type":"appendText","value":"!"}]');
  await w.run("apply", edit.id, "--save");
  const original = (await w.run("versions", "list", file)).versions.at(-1);
  await w.configure("servers", [
    { name: "local", command: cli, args: ["mcp", "serve", "--root", w.home], enabled: true },
  ]);
  const invoke = async (tool: string, args: object, status = "completed") => {
    const outer = await w.run(
      "mcp",
      "call",
      "local",
      `rowbin_${tool}`,
      "--arguments",
      JSON.stringify({ path: "Record.md", ...args }),
    );
    await w.run("approve", outer.id, outer.approval.id);
    return (await w.status(outer.id, status)).result;
  };
  const saved = await invoke("versions", {});
  expect(saved.versions).toHaveLength(2);
  expect(saved.usedBytes).toBeUndefined();
  expect((await invoke("version_diff", { from: original.id })).total).toBe(1);
  await invoke("versions", { path: "../outside.md" }, "failed");
  const restore = await invoke("version_restore", {
    version: original.id,
    revision: (await w.run("status", file)).revision,
  });
  const waiting = await w.status(restore.id, "waiting");
  expect(waiting.events.at(-1).action.preview.changes[0]).toMatchObject({
    before: "Version one!",
    after: "Version one",
  });
  expect((await w.run("status", file)).localVersion).toBeNull();
  await w.run("approve", restore.id, waiting.events.at(-1).id);
  await w.status(restore.id, "completed");
  expect(readFileSync(file, "utf8")).toBe("Version one!");
  const replace = await invoke("replace_original", {
    revision: (await w.run("status", file)).revision,
  });
  const approval = await w.status(replace.id, "waiting");
  expect(approval.events.at(-1).action).toMatchObject({
    kind: "Version request",
    mode: "replace_original",
    preview: { total: 1 },
  });
  expect(readFileSync(file, "utf8")).toBe("Version one!");
  await w.run("approve", replace.id, approval.events.at(-1).id);
  await w.status(replace.id, "completed");
  expect(readFileSync(file, "utf8")).toBe("Version one");
}, 30000);
