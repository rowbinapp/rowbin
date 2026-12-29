import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { pivotFixture } from "./fixtures/pivot";
import { cli, endpoint, workspace } from "./service";

test("MCP can join in-root files but cannot approve a change, follow an outside link or override a root", async () => {
  await using ws = await workspace();
  const root = join(ws.home, "shared");
  mkdirSync(root);
  ws.file("shared/data.csv", "id,amount\n1,23\n");
  ws.file("shared/codes.csv", "id,city\n1,Paris\n");
  const privateFile = ws.file("private.txt", "outside scope");
  symlinkSync(privateFile, join(root, "link.txt"));
  await ws.configure("servers", [
    { name: "local", enabled: true, command: cli, args: ["mcp", "serve", "--root", root] },
  ]);
  async function tool(name: string, data: object) {
    const job = await ws.run(
      "mcp",
      "call",
      "local",
      `rowbin_${name}`,
      "--arguments",
      JSON.stringify(data),
    );
    await ws.run("approve", job.id, job.approval.id);
    return job.id;
  }
  const joinId = await tool("query", {
    path: "data.csv",
    additionalFiles: [{ path: "codes.csv" }],
    sql: "select city,amount from data join data2 using(id)",
  });
  expect((await ws.status(joinId, "completed")).result.rows).toEqual([["Paris", 23]]);
  for (const [name, data] of [
    ["inspect", { path: "link.txt" }],
    ["inspect", { path: "../private.txt" }],
    [
      "query",
      { path: "data.csv", additionalFiles: [{ path: privateFile }], sql: "select * from data2" },
    ],
    ["inspect", { path: "data.csv", root: ws.home }],
    ["apply", { id: "anything" }],
  ] as const) {
    const id = await tool(name, data);
    const status = await ws.status(id, "failed");
    expect(JSON.stringify(status)).not.toContain("outside scope");
  }
  const current = await ws.status(await tool("inspect", { path: "data.csv" }), "completed");
  const item = await ws.status(
    await tool("propose", {
      path: "data.csv",
      revision: current.result.revision,
      changes: [{ type: "setCell", cell: "B2", value: "50" }],
    }),
    "completed",
  );
  expect(item.result.status).toBe("pending");
  expect(readFileSync(join(root, "data.csv"), "utf8")).toContain("1,23");
  await ws.run("reject", item.result.id);
  expect(await ws.run("proposals", "list")).toHaveLength(0);
}, 30000);

test("MCP-initiated inference does not contact a provider until the user approves", async () => {
  await using w = await workspace();
  using api = endpoint(() => JSON.stringify({ answer: "Confirmed." }));
  await w.run("providers", "set", "sample", "--url", api.url, "--model", "unit", "--default");
  w.file("small.txt", "Local file");
  await w.configure("servers", [
    { name: "workspace", enabled: true, command: cli, args: ["mcp", "serve", "--root", w.home] },
  ]);
  const call = await w.run(
    "mcp",
    "call",
    "workspace",
    "rowbin_ask",
    "--arguments",
    JSON.stringify({ path: "small.txt", prompt: "Test question" }),
  );
  await w.run("approve", call.id, call.approval.id);
  const id = (await w.status(call.id, "completed")).result.id;
  const nested = await w.status(id, "waiting");
  expect(api.prompts.length).toBe(0);
  const request = nested.events.find((e: { type: string }) => e.type === "approval");
  expect(request.action.kind).toBe("MCP request");
  await w.run("approve", nested.id, request.id);
  expect((await w.status(id, "completed")).result.answer).toBe("Confirmed.");
  expect(api.prompts).toHaveLength(1);
}, 12000);

test("enrichment respects a narrow selection, skips blank records and preserves columns on the right", async () => {
  await using w = await workspace();
  using api = endpoint(() =>
    JSON.stringify({ values: { Label: "Review" }, sources: ["local row"] }),
  );
  await w.run("providers", "set", "mock", "--url", api.url, "--model", "unit", "--default");
  const file = w.file("leads.csv", "Name,Private\r\nAda,unshared\r\n\r\nBea,unshared\r\n");
  const result = await w.run("enrich", file, "--fields", "Label", "--range", "A1:A4");
  expect(result.result.rows.map((r: { row: number }) => r.row)).toEqual([2, 4]);
  expect(api.prompts.join(" ")).not.toContain("unshared");
  const [p] = await w.run("proposals", "list");
  expect(p.preview.map((r: { at: string }) => r.at)).toEqual(["C1", "C2", "C4"]);
  await w.run("apply", p.id, "--save");
  expect(readFileSync(file, "utf8")).toContain("Bea,unshared,Review");
  const data = await w.run("inspect", file);
  expect(data.rows[3].cells).toEqual(["Bea", "unshared", "Review"]);
  await expect(w.run("enrich", file, "--fields", "Private", "--range", "A1:A2")).rejects.toThrow(
    "unique",
  );
}, 12000);

test("a stale change is refused and oversized output is drained with a truncation indicator", async () => {
  await using w = await workspace();
  const file = w.file("memo.txt", "first");
  const doc = await w.run("inspect", file);
  writeFileSync(file, "second");
  const stale = await w.exec([
    "--json",
    "propose",
    file,
    "--revision",
    doc.revision,
    "--changes",
    JSON.stringify([{ type: "replaceText", find: "first", value: "other" }]),
  ]);
  expect(stale.code).toBe(3);
  expect(readFileSync(file, "utf8")).toBe("second");
  await w.configure("commands", [
    {
      name: "large",
      enabled: true,
      command: process.execPath,
      args: ["-e", "console.log('x'.repeat(600000))"],
      timeout: 4,
    },
  ]);
  const job = await w.run("run", "large");
  await w.run("approve", job.id, job.approval.id);
  const done = await w.status(job.id, "completed");
  expect(done.result.truncated).toBe(true);
  expect(done.result.stdout.length).toBe(128 * 1024);
}, 15000);

test("damaged or mislabeled Office packages fail consistently before inspection, editing or SQL", async () => {
  await using w = await workspace();
  const file = w.file("Mislabeled.xlsx", "regular text");
  for (const args of [
    ["inspect", file],
    ["query", "SELECT * FROM data", "--file", file],
    ["propose", file, "--changes", "[]"],
  ]) {
    const result = await w.exec(["--json", ...args]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.output).error).toContain("Office document");
  }
  expect(readFileSync(file, "utf8")).toBe("regular text");
});

test("a selected workbook range cannot expand to another sheet, even without --sheet", async () => {
  await using w = await workspace();
  const file = join(w.home, "Two.xlsx");
  const parts = unzipSync(pivotFixture());
  function add(member: string, end: string, xml: string) {
    parts[member] = strToU8(strFromU8(parts[member]).replace(end, xml + end));
  }
  add("xl/workbook.xml", "</sheets>", '<sheet name="Internal" sheetId="2" r:id="rId4"/>');
  add(
    "xl/_rels/workbook.xml.rels",
    "</Relationships>",
    '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>',
  );
  add(
    "[Content_Types].xml",
    "</Types>",
    '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
  );
  parts["xl/worksheets/sheet2.xml"] = strToU8(
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>confidential</t></is></c></row></sheetData></worksheet>',
  );
  writeFileSync(file, zipSync(parts));
  expect((await w.run("inspect", file, "--sheet", "Internal")).rows[0].cells[0]).toBe(
    "confidential",
  );
  const steps = [
    { action: "inspect", sheet: "Internal", range: "A1:B5" },
    {
      action: "propose",
      changes: [{ type: "setCell", sheet: "Internal", cell: "A2", value: "No" }],
    },
    { action: "propose", changes: [{ type: "setCell", cell: "B2", value: "No" }] },
    { action: "query", sql: "select * from data" },
    { answer: "Read two cities." },
  ];
  using api = endpoint(() => JSON.stringify(steps.shift()));
  await w.run("providers", "set", "mock", "--url", api.url, "--model", "unit", "--default");
  const { result } = await w.run("ask", "Read cities", "--file", file, "--range", "A1:A3");
  expect(result.evidence[0].rows).toEqual([
    [2, "London"],
    [3, "Paris"],
  ]);
  expect(api.prompts[0]).not.toContain("Internal");
  expect(api.prompts.join("\n")).not.toMatch(/confidential|Amount/);
  expect(api.prompts.at(-1)).toContain("Only the selected sheet");
  expect(api.prompts.at(-1)).toContain("outside the selected range");
  expect(await w.run("proposals", "list")).toHaveLength(0);
}, 20000);
