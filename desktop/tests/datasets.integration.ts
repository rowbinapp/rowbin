import { expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { rpc } from "./bridge";
import { cli, workspace } from "./service";

// 12,048 synthetic orders. Every fourth order belongs to North, every
// tenth has no revenue, and Order ID is a string with leading zeros.
function orders(home: string) {
  const path = join(home, "Orders.parquet");
  copyFileSync(join(import.meta.dir, "fixtures/Orders.parquet"), path);
  return path;
}
test("Parquet skips the editor buffer, respects scope, and exports complete results atomically", async () => {
  await using w = await workspace();
  const path = orders(w.home);
  const original = readFileSync(path);
  const file = await rpc(w.home, { op: "open", path });
  expect(file).toMatchObject({
    data: "",
    readOnly: true,
    engine: "duckdb",
    kind: "parquet",
    size: original.length,
  });
  const { revision } = file;
  const page = await w.run(
    "inspect",
    path,
    "--offset",
    "1",
    "--limit",
    "2",
    "--search",
    "north",
    "--sort",
    "Units",
    "--descending",
    "--stats",
    "Revenue",
  );
  expect(page).toMatchObject({
    revision,
    engine: "duckdb",
    matched: 3012,
    total: 12048,
    offset: 1,
    stats: { column: "Revenue", nulls: 603 },
  });
  expect(page.schema.columns).toEqual([
    "Order ID",
    "Region",
    "Channel",
    "Units",
    "Revenue",
    "Order date",
  ]);
  expect(page.rows[0]).toEqual({
    row: 149,
    cells: ["00149", "North", "Web", 58, "61.25", "2026-05-29"],
  });
  const select = 'SELECT _row, "Order ID", Revenue FROM data ORDER BY _row';
  const result = await w.run("query", select, "--file", path);
  expect(result.truncated).toBe(true);
  expect(result.rows).toHaveLength(200);
  expect(result.rows.slice(0, 2)).toEqual([
    [1, "00001", null],
    [2, "00002", "1.25"],
  ]);
  expect(result.sources[0].revision).toBe(revision);
  const binary = await w.run(
    "query",
    "SELECT CAST('ab' AS BLOB) FROM data LIMIT 1",
    "--file",
    path,
  );
  expect(binary.rows).toEqual([["0x6162"]]);
  const chart = await w.run(
    "chart",
    "create",
    "--file",
    path,
    "--x",
    "Region",
    "--y",
    "Units",
    "--aggregation",
    "sum",
  );
  expect(chart.data.inputRows).toBe(12048);
  expect(chart.data.series[0].values).toEqual([102384, 105396, 102408, 105420]);
  const to = join(w.home, "Export.csv");
  const output = await w.run("query", select, "--file", path, "--export", to);
  expect(output.exported).toBe(12048);
  expect(readFileSync(to, "utf8").trimEnd().split("\n")).toHaveLength(12049);
  await expect(w.run("query", select, "--file", path, "--export", to)).rejects.toThrow(
    "never replaces",
  );
  const copy = join(w.home, "Copy.csv");
  await w.run("export", path, "--to", copy);
  expect(readFileSync(copy, "utf8").split("\n")[0]).toBe(page.schema.columns.join(","));
  await expect(
    rpc(w.home, {
      op: "propose",
      path,
      revision,
      changes: [{ type: "setCell", cell: "A2", value: "changed" }],
    }),
  ).rejects.toThrow("read-only");
  await expect(w.run("enrich", path, "--fields", "test")).rejects.toThrow("read-only");
  expect(readFileSync(path)).toEqual(original);
  writeFileSync(path, "changed");
  await expect(rpc(w.home, { op: "inspect", path, revision })).rejects.toThrow("changed");
  await expect(
    rpc(w.home, { op: "query", sources: [{ path, revision }], sql: select }),
  ).rejects.toThrow("changed");
  expect((await rpc(w.home, { op: "chart", action: "get", id: chart.id })).stale).toBe(true);
}, 30000);

test("CSV and TSV preserve quoted fields, duplicate identifiers, physical records and current edits", async () => {
  await using w = await workspace();
  const path = w.file(
    "quoted.tsv",
    '\uFEFFid\tname\tname\t_row\tunits\r\n001\t"A\r\nB"\tx\tleft\t12\r\n\r\n002\tAnn\ty\tright\t3\r\n',
  );
  const sql = "SELECT * FROM data ORDER BY _row";
  const before = await w.run("query", sql, "--file", path);
  expect(before.engine).toBe("sqlite");
  const fromDuck = await w.run("query", sql, "--file", path, "--engine", "duckdb");
  expect(fromDuck.columns).toEqual(["_row", "id", "name", "name_2", "_row_2", "units"]);
  expect(fromDuck.rows).toEqual(before.rows);
  expect(fromDuck.rows[2][0]).toBe(4);
  const sales = orders(w.home);
  const region = w.file("region.csv", "code,label\nNorth,North Coast\nEast,East Coast\n");
  const meta = await w.run("status", region);
  await rpc(w.home, {
    op: "edit",
    path: region,
    revision: meta.revision,
    changes: [{ type: "setCell", cell: "B2", value: "New North" }],
  });
  const joined = await w.run(
    "query",
    "WITH areas AS (SELECT Region, COUNT(*) AS orders FROM data GROUP BY Region) SELECT label, orders FROM areas JOIN data2 ON Region=code ORDER BY label",
    "--file",
    sales,
    "--file",
    region,
  );
  expect(joined.rows).toEqual([
    ["East Coast", 3012],
    ["New North", 3012],
  ]);
  expect(readFileSync(region, "utf8")).toContain("North Coast");
  await expect(w.run("query", sql, "--file", sales, "--range", "A1:B2")).rejects.toThrow(
    "cell ranges",
  );
  await expect(w.run("query", sql, "--file", sales, "--select-for", "1")).rejects.toThrow(
    "enrichment",
  );
}, 30000);

test("row and column boundaries route narrow and wide CSVs into bounded pages", async () => {
  await using w = await workspace();
  const path = w.file("tall.csv", `code\n${"01\n".repeat(1048576)}`);
  const last = await w.run("inspect", path, "--offset", "1048575", "--limit", "1");
  expect(last).toMatchObject({
    engine: "duckdb",
    total: 1048576,
    rows: [{ row: 1048577, cells: ["01"] }],
  });
  const wide = w.file("wide.csv", `${"value,".repeat(16384)}code\n${"3,".repeat(16384)}00001\n`);
  const tail = await w.run("inspect", wide, "--column-offset", "16383", "--limit", "1");
  expect(tail).toMatchObject({
    engine: "duckdb",
    firstColumn: 16384,
    columns: 16385,
    rows: [{ row: 2, cells: [3, "00001"] }],
  });
  expect(tail.schema.columns.slice(-2)).toEqual(["value_16384", "code"]);
  expect(tail.schema.types.slice(-2)).toEqual(["BIGINT", "VARCHAR"]);
  expect((await w.run("query", tail.viewSql, "--file", wide)).rows).toEqual([[2, 3, "00001"]]);
  const copy = join(w.home, "copy.csv");
  await w.run("export", wide, "--to", copy);
  expect(readFileSync(copy, "utf8")).toBe(
    `${tail.schema.columns.join(",")}\n${"3,".repeat(16384)}00001\n`,
  );
}, 30000);

test("wide dataset search spans column windows and the export tracks complete CSV records", async () => {
  await using w = await workspace();
  const columns = Array.from({ length: 4097 }, (_, i) => `field${i}`);
  columns[0] = "__rowbin_term";
  columns[1] = "__rowbin_id";
  const header = columns.join(",");
  const middle = "x,".repeat(4095);
  const first = `"a,\nquoted",${middle}00001`;
  const second = `"b,\nquoted",${middle}00002`;
  const third = `other,${middle}20005`;
  const path = w.file("records.csv", [header, first, second, third, ""].join("\n"));
  const sql =
    "SELECT _row,field4096 FROM data WHERE rowbin_matches(_row, '0000') ORDER BY field4096 DESC";
  const query = await w.run("query", sql, "--file", path, "--engine", "duckdb");
  expect(query.rows).toEqual([
    [3, "00002"],
    [2, "00001"],
  ]);
  const to = join(w.home, "sorted.csv");
  const view = { search: "0000", sort: "field4096", descending: true };
  await rpc(w.home, { op: "datasetExport", sources: [{ path }], to, view });
  expect(readFileSync(to, "utf8")).toBe([header, second, first, ""].join("\n"));
}, 30000);

test("view exports preserve literal filters and stable row order without editing SQL", async () => {
  await using w = await workspace();
  const path = w.file(
    "shops.csv",
    "shop,amount;units\nO'Neil; Goods,2\nOther,7\nO'Neil; Goods,4\n",
  );
  const sources = [{ path }];
  const view = { search: "O'Neil;", sort: "amount;units", descending: true };
  const to = join(w.home, "shops-filtered.csv");
  const result = await rpc(w.home, { op: "datasetExport", view, sources, to });
  expect(result.exported).toBe(2);
  expect(readFileSync(to, "utf8")).toBe("shop,amount;units\nO'Neil; Goods,4\nO'Neil; Goods,2\n");
  const sql = `SELECT "amount;units" FROM data WHERE shop='O''Neil; Goods' ORDER BY 1 DESC`;
  expect((await w.run("query", sql, "--engine", "duckdb", "--file", path)).rows).toEqual([
    [4],
    [2],
  ]);
  const invalid = join(w.home, "ambiguous.csv");
  await expect(
    rpc(w.home, { op: "datasetExport", view, sql, sources, to: invalid }),
  ).rejects.toThrow("one dataset view");
  expect(existsSync(invalid)).toBe(false);
});

test("dataset SQL and chart tools work through the MCP server with revocable access", async () => {
  await using w = await workspace();
  orders(w.home);
  const grant = await rpc(w.home, {
    op: "shareSave",
    root: w.home,
    client: "custom",
    policy: { read: "allow", propose: "allow" },
  });
  const call = (tool: string, args: Record<string, unknown>) =>
    rpc(w.home, { op: "shareCall", id: grant.id, tool: `rowbin_${tool}`, arguments: args });
  await w.configure("servers", [
    { name: "datasets", enabled: true, command: cli, args: grant.config.args },
  ]);
  const viaStdio = async (name: string, params: object) => {
    const job = await w.run(
      "mcp",
      "call",
      "datasets",
      `rowbin_${name}`,
      "--arguments",
      JSON.stringify(params),
    );
    await w.run("approve", job.id, job.approval.id);
    return (await w.status(job.id, "completed")).result;
  };
  const path = "Orders.parquet";
  const result = await viaStdio("inspect", { path, limit: 2, stats: "Units" });
  expect(result).toMatchObject({
    readOnly: true,
    engine: "duckdb",
    total: 12048,
    stats: { min: 10, max: 59 },
  });
  expect(result.appLink).toStartWith("rowbin://file/");
  const { revision } = result;
  const aggregate = await viaStdio("query", { path, revision, sql: "SELECT count(*) FROM data" });
  expect(aggregate.rows).toEqual([[12048]]);
  const chart = await call("create_chart", {
    source: { path, revision, search: "north" },
    spec: { x: "Channel", aggregation: "count" },
  });
  expect(chart.appLink).toStartWith("rowbin://chart/");
  const preview = await rpc(w.home, { op: "chart", action: "get", id: chart.id });
  expect(preview.data.inputRows).toBe(3012);
  expect(preview.data.series[0].values).toEqual([1004, 1004, 1004]);
  await expect(
    call("create_chart", {
      source: { path, revision, search: "north", sql: "SELECT * FROM data" },
      spec: { x: "Channel", aggregation: "count" },
    }),
  ).rejects.toThrow("SQL WHERE");
  await expect(call("query", { path, revision: "old", sql: "SELECT * FROM data" })).rejects.toThrow(
    "changed",
  );
  await expect(call("query", { path, sql: "SELECT 1", to: "escape.csv" })).rejects.toThrow();
  symlinkSync(join(w.home, path), join(w.home, "link.parquet"));
  await expect(call("inspect", { path: "link.parquet" })).rejects.toThrow();
  await expect(
    call("query", {
      path,
      additionalFiles: [{ path: "../outside.csv" }],
      sql: "SELECT * FROM data2",
    }),
  ).rejects.toThrow();
  await rpc(w.home, { op: "shareRemove", id: grant.id });
  await expect(call("inspect", { path })).rejects.toThrow();
}, 45000);

test("cancellation, invalid SQL and failed exports leave no partial files or worker directories", async () => {
  await using w = await workspace();
  const path = orders(w.home);
  const to = join(w.home, "partial.csv");
  const sources = [{ path }];
  for (const sql of [
    "SELECT * FROM read_csv('x.csv')",
    "SELECT * FROM duckdb_settings()",
    "SELECT * FROM data; COPY data TO 'out.csv'",
    "SELECT nonexistent FROM data",
  ]) {
    await expect(rpc(w.home, { op: "datasetExport", sql, sources, to })).rejects.toThrow();
    expect(existsSync(to)).toBe(false);
  }
  const sql =
    "SELECT sum(a.Units * b.Units * c.Units) FROM data a CROSS JOIN data b CROSS JOIN data c";
  const scratch = () => readdirSync(w.home).filter((s) => s.startsWith("rowbin-query-"));
  for (const request of [
    { op: "datasetExport", sources, to, sql },
    { op: "chart", action: "preview", source: { sources, sql } },
  ]) {
    const analysisId = crypto.randomUUID();
    const slow = rpc(w.home, { ...request, analysisId }).then(() => "", String);
    const deadline = Date.now() + 6000;
    while (!scratch().length && Date.now() < deadline) await Bun.sleep(15);
    await rpc(w.home, { op: "cancelAnalysis", analysisId });
    expect(await slow).toContain("Cancelled");
    expect(existsSync(to)).toBe(false);
    expect(scratch()).toHaveLength(0);
  }
  expect((await w.run("query", "SELECT count(*) FROM data", "--file", path)).rows).toEqual([
    [12048],
  ]);
}, 30000);
