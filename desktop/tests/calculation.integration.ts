import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { rpc } from "./bridge";
import { endpoint, workspace } from "./service";

test("chart breakdown keeps all Q1 months and the saved revision across restart and source changes", async () => {
  await using w = await workspace();
  const path = join(w.home, "Sales.csv");
  copyFileSync(resolve("desktop/examples/Sales.csv"), path);
  const c = await w.run(
    "chart",
    "create",
    "--file",
    path,
    "--x",
    "Quarter",
    "--y",
    "Revenue",
    "--aggregation",
    "sum",
  );
  const calc = () =>
    w.run(
      "chart",
      "calculation",
      c.id,
      "--version",
      "1",
      "--category",
      "Q1",
      "--series",
      "Revenue",
    );
  const q = await calc();
  expect(q.value).toBe(62750);
  expect(
    q.items.map((r: { name: string; cell: string; value: number }) => [r.name, r.cell, r.value]),
  ).toEqual([
    ["Jan", "B2", 18400],
    ["Feb", "B3", 20750],
    ["Mar", "B4", 23600],
  ]);
  expect((await w.run("link", "--resolve", q.items[1].appLink)).range).toBe("B3");
  await w.restart();
  w.file("Sales.csv", "Month,Revenue,Quarter\nJan,1,Q1");
  expect(await calc()).toMatchObject({ stale: true, value: 62750, counts: { included: 3 } });
  await expect(w.run("link", "--resolve", q.items[1].appLink)).rejects.toThrow("changed");
});

test("filtered dataset counts every contribution and missing amount with scoped, revocable row links", async () => {
  await using w = await workspace();
  const path = join(w.home, "Orders.parquet");
  copyFileSync(resolve("desktop/tests/fixtures/Orders.parquet"), path);
  const q = await w.run(
    "dataset",
    "calculation",
    path,
    "--sum",
    "Revenue",
    "--search",
    "North",
    "--section",
    "included",
    "--limit",
    "2",
  );
  expect(q.counts).toEqual({ included: 2409, review: 603, filtered: 9036 });
  expect(q.items).toHaveLength(2);
  expect(q.hasMore).toBeTrue();
  const g = await rpc(w.home, { op: "shareSave", root: w.home, client: "custom", policy: {} });
  const call = (tool: string, args: object) =>
    rpc(w.home, { op: "shareCall", id: g.id, tool: `rowbin_${tool}`, arguments: args });
  const args = {
    path: "Orders.parquet",
    sum: "Revenue",
    search: "North",
    section: "included",
    offset: 2408,
  };
  const report = await call("dataset_calculation", args);
  expect(report.items).toHaveLength(1);
  expect(report.value).toBe(q.value);
  expect(JSON.stringify(report)).not.toContain(w.home);
  const link = report.items[0].appLink;
  expect((await w.run("link", "--resolve", link)).datasetRow).toBe(report.items[0].row);
  const chart = await call("create_chart", {
    source: { path: "Orders.parquet" },
    spec: { x: "Region", y: ["Revenue"], aggregation: "sum" },
  });
  const target = {
    id: chart.id,
    version: chart.version,
    category: "North",
    series: "Revenue",
    limit: 2,
  };
  const result = await call("chart_calculation", target);
  expect(result.value).toEqual(q.value);
  expect(result.counts).toEqual({ ...q.counts, filtered: 0 });
  await rpc(w.home, { op: "shareRemove", id: g.id });
  await expect(w.run("link", "--resolve", link)).rejects.toThrow();
  await expect(call("chart_calculation", target)).rejects.toThrow();
}, 30000);

test("pending reassignment distinguishes a filtered reference table and links to its review", async () => {
  await using w = await workspace();
  const root = join(w.home, "Invoices");
  mkdirSync(root);
  for (const f of ["Teams.csv", "Cedar.txt", "Harbor.md", "Linden.txt", "Willow.md"])
    copyFileSync(resolve("desktop/examples/Invoices", f), join(root, f));
  const { id, version } = await w.run("project", "create", "Bills", "--root", root, "--wait");
  const run = (op: string, ...args: string[]) => w.run("project", op, id, ...args);
  const file = (await run("records", "--kind", "csv")).items[0].id;
  const fields = [
    {
      id: "team",
      type: "link",
      label: "Team",
      lookup: { field: "document", file, key: "Document", display: "Team" },
    },
    { id: "total", label: "Total", type: "currency", currencyCode: "USD" },
  ];
  const views = [
    {
      id: "assigned",
      name: "Assigned",
      filters: [{ field: "team", op: "filled" }],
    },
  ];
  await run("layout", JSON.stringify({ fields, views }), "--version", String(version));
  const invoices = (await run("records")).items.filter((r: { reference: boolean }) => !r.reference);
  for (const [i, r] of invoices.entries())
    await run("manual", r.id, "total", r.revision, String(225 + 150 * i));
  const approve = async () => {
    const records = await run("records", "--review");
    await run(
      "review",
      "accept",
      JSON.stringify(
        records.items
          .filter((r: { reference: boolean }) => !r.reference)
          .map((r: { id: string; revision: string }) => ({ file: r.id, revision: r.revision })),
      ),
      "--epoch",
      String(records.epoch),
    );
  };
  await approve();
  const calc = () => run("calculation", "--view", "assigned", "--value", "total");
  expect((await calc()).value).toBe(1800);
  writeFileSync(
    join(root, "Teams.csv"),
    "Document,Team\nCedar.txt,Marketing\nHarbor.md,Marketing\nLinden.txt,Operations\nWillow.md,Marketing\n",
  );
  await run("index", "--wait");
  const q = await calc();
  expect(q).toMatchObject({
    value: 1575,
    excludedValue: 225,
    currency: "USD",
    counts: { included: 3, review: 1, filtered: 1 },
  });
  const grant = await rpc(w.home, {
    op: "shareSave",
    root,
    client: "custom",
    projects: [id],
    policy: { read: "deny", projectRead: "allow" },
  });
  const remote = await rpc(w.home, {
    op: "shareCall",
    id: grant.id,
    tool: "rowbin_project_calculation",
    arguments: { project: id, view: "assigned", value: "total", section: "review" },
  });
  expect(remote.value).toBe(1575);
  expect(remote.items[0].previous).toBeUndefined();
  expect(JSON.stringify(remote)).not.toContain(root);
  expect((await w.run("link", "--resolve", remote.items[0].reviewLink)).kind).toBe("record");
  await rpc(w.home, { op: "shareRemove", id: grant.id });
  await expect(w.run("link", "--resolve", remote.items[0].reviewLink)).rejects.toThrow();
  expect(q.items.find((item: { section: string }) => item.section === "filtered").reason).toBe(
    "Reference table",
  );
  const row = q.items[0];
  expect(row).toMatchObject({
    name: "Cedar.txt",
    field: "team",
    previous: "Operations",
    proposed: "Marketing",
    evidence: { cell: "B2" },
  });
  expect(await w.run("link", "--resolve", row.reviewLink)).toMatchObject({
    kind: "record",
    field: "team",
    file: row.file,
  });
  const c = await w.run(
    "chart",
    "create",
    "--project",
    id,
    "--view",
    "assigned",
    "--x",
    "Team",
    "--y",
    "Total",
    "--aggregation",
    "sum",
  );
  const point = () =>
    w.run("chart", "calculation", c.id, "--version", "1", "--category", "Marketing");
  expect((await point()).value).toBe(1050);
  await approve();
  expect((await calc()).value).toBe(1800);
  expect(await point()).toMatchObject({ stale: true, value: 1050 });
  const preview = await w.run("chart", "refresh", c.id);
  await w.run("chart", "refresh", c.id, "--version", "1", "--confirm", preview.previewToken);
  await expect(point()).rejects.toThrow("changed");
  expect(
    (await w.run("chart", "calculation", c.id, "--version", "2", "--category", "Marketing")).value,
  ).toBe(1275);
  await expect(run("calculation", "--epoch", String(q.epoch))).rejects.toThrow("changed");
  await expect(w.run("link", "--resolve", row.reviewLink)).rejects.toThrow();
}, 30000);

test("a correct aggregate alone does not support an incomplete explanation", async () => {
  await using w = await workspace();
  const path = join(w.home, "Sales.csv");
  copyFileSync(resolve("desktop/examples/Sales.csv"), path);
  let answer = "Q1 was 62,750 from January 18,400 and March 23,600.";
  using api = endpoint((prompt) =>
    prompt.includes("Previous action:")
      ? answer
      : JSON.stringify({
          action: "show_calculation",
          source: 1,
          group: "Quarter",
          category: "Q1",
          value: "Revenue",
        }),
  );
  await w.run("providers", "set", "local", "--url", api.url, "--model", "demo", "--default");
  const ask = async () =>
    (await w.run("ask", "Give a breakdown of Q1 revenue", "--file", path)).result;
  const partial = await ask();
  expect(partial.calculations[0].items[1]).toMatchObject({ name: "Feb", cell: "B3", value: 20750 });
  expect(partial.calculationWarnings[0]).toContain("omits");
  answer = "January 18,400 + February 20,750 + March 23,600 = 62,750.";
  expect((await ask()).calculationWarnings).toBeUndefined();
  answer += " Extra 500.";
  expect((await ask()).calculationWarnings[0]).toContain("extra");
}, 30000);

test("register calculations keep units separate and never add a value with an unknown unit", async () => {
  await using w = await workspace();
  const root = join(w.home, "Expenses");
  mkdirSync(root);
  for (const name of ["A", "B", "C"]) writeFileSync(join(root, `${name}.txt`), name);
  const { id, version } = await w.run("project", "create", "Expenses", "--root", root, "--wait");
  const run = (op: string, ...args: string[]) => w.run("project", op, id, ...args);
  const fields = [
    { id: "code", label: "Unit", type: "text" },
    { id: "amount", label: "Amount", type: "currency", currencyField: "code" },
  ];
  await run("layout", JSON.stringify({ fields }), "--version", String(version));
  for (const [i, row] of (await run("records")).items.entries()) {
    await run("manual", row.id, "amount", row.revision, String(i + 1));
    if (i < 2) await run("manual", row.id, "code", row.revision, i === 0 ? "USD" : "EUR");
  }
  const report = await run("calculation", "--value", "amount");
  expect(report.value).toBeUndefined();
  expect(report.totals).toMatchObject([
    { currency: "EUR", value: 2 },
    { currency: "USD", value: 1 },
  ]);
  expect(report.counts).toEqual({ included: 2, review: 1, filtered: 0 });
  expect(report.items[2]).toMatchObject({ reason: "Missing currency", section: "review" });
  for (const aggregation of ["sum", "average", "max"]) {
    await expect(
      w.run(
        "chart",
        "create",
        "--project",
        id,
        "--x",
        "kind",
        "--y",
        "Amount",
        "--aggregation",
        aggregation,
      ),
    ).rejects.toThrow("currency");
  }
  const count = await run("calculation", "--filter", "A.txt");
  expect(count).toMatchObject({
    value: 1,
    operation: "count",
    counts: { included: 1, filtered: 2, review: 0 },
  });
  using api = endpoint((prompt) =>
    JSON.stringify(
      prompt.includes("Tool result:")
        ? { answer: "Three records total 3." }
        : { action: "rowbin_project_calculation" },
    ),
  );
  await w.run("providers", "set", "local", "--url", api.url, "--model", "demo", "--default");
  expect((await run("ask", "How many records?")).result.calculations[0].value).toBe(3);
}, 30000);

test("ranged cell evidence respects headers and SQL results disclose the source without inventing rows", async () => {
  await using w = await workspace();
  const path = w.file("Range.csv", "Key,Category,Units\nA,Week,Units\nB,W1,10\nC,W1,\nD,W1,20\n");
  const chart = (params: object) => rpc(w.home, { op: "chart", ...params });
  const source = { path, range: "B2:C5" };
  const spec = { x: "Week", y: ["Units"], aggregation: "sum" };
  const grid = await chart({ action: "calculation", source, spec, category: "W1" });
  expect(grid.counts).toMatchObject({ included: 2, review: 1 });
  expect(grid.items.map((r: { cell: string }) => r.cell)).toEqual(["C3", "C4", "C5"]);
  const count = await chart({
    action: "calculation",
    source,
    spec: { x: "Week", aggregation: "count" },
    category: "W1",
  });
  expect(count).toMatchObject({ value: 3, operation: "count" });
  expect(count.items[0].cell).toBe("B3");
  const sql = "SELECT Week, SUM(Units) AS Units FROM data GROUP BY Week";
  const result = await chart({
    action: "calculation",
    source: { sources: [source], sql },
    spec: { ...spec, aggregation: "none" },
    category: "W1",
  });
  expect(result).toMatchObject({ sql, items: [], value: 30 });
  expect(result.sources[0].revision).toBe(grid.revision);
  expect(result.unavailable).toContain("SQL");
}, 30000);

test("DuckDB charts retain counts when the source changes and never substitute new rows", async () => {
  await using w = await workspace();
  const path = w.file("Measure.csv", "Team,Cost\nA,10\nA,\nB,3\n");
  const source = { path, engine: "duckdb" };
  const chart = (params: object) => rpc(w.home, { op: "chart", ...params });
  const c = await chart({
    action: "create",
    source,
    spec: { x: "Team", y: ["Cost"], aggregation: "sum" },
  });
  const inspect = () =>
    chart({ action: "calculation", id: c.id, version: c.version, category: "A" });
  const result = await inspect();
  expect(result.counts).toEqual({ included: 1, review: 1, filtered: 0 });
  expect(result.items[0]).toMatchObject({ row: 2, column: 1, value: 10 });
  const count = await chart({
    action: "calculation",
    source,
    spec: { x: "Team", aggregation: "count" },
    category: "A",
  });
  expect(count).toMatchObject({ value: 2, counts: { included: 2, review: 0 } });
  w.file("Measure.csv", "Team,Cost\nA,99\n");
  await expect(
    w.run("dataset", "calculation", path, "--revision", result.revision),
  ).rejects.toThrow("changed");
  expect(await inspect()).toMatchObject({
    items: [],
    stale: true,
    counts: { included: 1, review: 1 },
    value: 10,
  });
  await expect(w.run("link", "--resolve", result.items[0].appLink)).rejects.toThrow("changed");
}, 30000);
