import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { rpc } from "./bridge";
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

test("profile history limits take effect per file on save and protect pins", async () => {
  await using w = await workspace();
  const first = w.file("First.txt", "Start");
  const second = w.file("Second.txt", "Start");
  const list = (path: string) => w.run("versions", "list", path);
  const change = async (path: string, value: string) => {
    const revision = await rpc(w.home, { op: "diskRevision", path });
    const draft = await rpc(w.home, {
      op: "edit",
      path,
      revision,
      changes: [{ type: "appendText", value }],
    });
    await rpc(w.home, { op: "save", path, revision: draft.revision });
  };
  expect((await w.run("settings")).versionHistoryLimit).toBe(10);
  expect(await list(first)).toMatchObject({ limit: 10, limitBytes: 2_000_000_000, usedBytes: 0 });
  for (const value of [0, 1, 2.5, 1001, "30", null]) {
    await expect(
      rpc(w.home, { op: "setSettings", name: "versionHistoryLimit", value }),
    ).rejects.toThrow("whole number");
  }
  await expect(w.run("versions", "limit", "1")).rejects.toThrow("whole number");
  for (let i = 0; i < 11; i++) await change(second, String(i));
  const recent = (await list(second)).versions;
  expect(recent).toHaveLength(10);
  expect(await w.run("versions", "limit", "1000")).toEqual({ limit: 1000, previous: 10 });
  for (let i = 0; i < 32; i++) await change(first, String(i));
  const before = (await list(first)).versions;
  expect(before).toHaveLength(33);
  const reduced = await w.run("versions", "limit", "2");
  expect(reduced).toMatchObject({ limit: 2, previous: 1000 });
  expect(reduced.warning).toContain("next time");
  await expect(
    rpc(w.home, { op: "setSettings", name: "versionHistoryLimit", previous: 1000, value: 50 }),
  ).rejects.toThrow("changed");
  await w.restart();
  expect((await w.run("settings")).versionHistoryLimit).toBe(2);
  expect((await list(first)).versions).toEqual(before);
  const original = before.at(-1).id;
  await w.run("versions", "pin", first, original);
  await w.run("versions", "unpin", first, original);
  expect((await list(first)).versions).toEqual(before);
  await w.run("versions", "pin", first, original);
  await change(first, "!");
  const trimmed = await list(first);
  expect(trimmed.limit).toBe(2);
  expect(trimmed.versions).toHaveLength(3);
  expect(trimmed.versions[2]).toMatchObject({ id: original, pinned: true });
  expect((await list(second)).versions).toEqual(recent);
  await change(second, "!");
  expect((await list(second)).versions).toHaveLength(2);
  await w.run("versions", "restore", first, original);
  expect((await w.run("inspect", first)).sections[0].text).toBe("Start");
}, 30000);

test("chunked Office history preserves exact archive bytes even when the visible diff is empty", async () => {
  await using w = await workspace();
  for (const ext of ["docx", "xlsx"]) {
    const template = join(w.home, `Blank.${ext}`);
    await w.run("new", template);
    const parts = unzipSync(readFileSync(template));
    const numbers = Array.from({ length: 60000 }, (_, i) => String(i)).join(" ");
    parts["customXml/item1.xml"] = strToU8(`<data>${numbers}</data>`);
    const before = Buffer.from(zipSync(parts));
    expect(before.length).toBeGreaterThan(65536);
    const path = join(w.home, `Full.${ext}`);
    writeFileSync(path, before);
    const part = ext === "docx" ? "word/document.xml" : "xl/worksheets/sheet1.xml";
    const xml = strFromU8(parts[part]);
    parts[part] = strToU8(
      ext === "docx"
        ? xml.replace('w:top="1440"', 'w:top="2880"')
        : xml.replace(
            "<sheetData/>",
            '<cols><col min="1" max="1" width="25" customWidth="1"/></cols><sheetData/>',
          ),
    );
    expect(strFromU8(parts[part])).not.toBe(xml);
    const after = Buffer.from(zipSync(parts));
    const revision = await rpc(w.home, { op: "diskRevision", path });
    const draft = await rpc(w.home, {
      op: "draft",
      path,
      revision,
      base: revision,
      data: after.toString("base64"),
    });
    await rpc(w.home, { op: "save", path, revision: draft.revision });
    const { versions } = await w.run("versions", "list", path);
    expect(versions[1].size).toBe(before.length);
    expect(versions[0].size).toBe(after.length);
    const diff = await w.run("versions", "diff", path, versions[1].id, versions[0].id);
    expect(diff).toMatchObject({ total: 0, identical: false });
    await w.restart();
    await w.run("versions", "restore", path, versions[1].id);
    const copy = join(w.home, `Copy.${ext}`);
    await w.run("export", path, "--to", copy);
    expect(readFileSync(copy)).toEqual(before);
    expect(readFileSync(path)).toEqual(after);
  }
}, 30000);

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
