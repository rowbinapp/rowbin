import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { rpc } from "./bridge";
import { cli, endpoint, workspace } from "./service";

type Params = Record<string, unknown>;
const chart =
  (home: string) =>
  (action: string, p: Params = {}) =>
    rpc(home, { op: "chart", action, ...p });
const spec = {
  title: "Team spend",
  type: "column",
  x: "Team",
  y: ["Cost"],
  aggregation: "sum",
  sort: "valueDesc",
};

test("local charts aggregate verified cells, preserve last result and require confirmation to refresh", async () => {
  await using w = await workspace();
  const file = "Sales.csv";
  const start = "Team,Cost,Units\nEast,31,1\nWest,15,2\nEast,16,4\n";
  const path = w.file(file, start);
  const call = chart(w.home);
  const hasSavedCharts = async () => (await rpc(w.home, { op: "inbox" })).hasSavedCharts;
  const source = { path };
  const p = await call("preview", { source, spec });
  expect(p.data.labels).toEqual(["East", "West"]);
  expect(p.data.series[0].values).toEqual([47, 15]);
  expect(p.source.revision).toBeString();
  expect(p.columns).toEqual(["Team", "Cost", "Units"]);
  expect(await call("list")).toEqual([]);
  expect(await hasSavedCharts()).toBe(false);
  const saved = await call("create", { source: p.source, spec: p.spec });
  expect(await hasSavedCharts()).toBe(true);
  expect(saved.status).toBe("saved");
  expect(saved.appLink).toStartWith("rowbin://chart/");
  expect(saved.version).toBe(1);
  const { id, version } = saved;
  await w.restart();
  expect(await hasSavedCharts()).toBe(true);
  expect((await call("list"))[0]).toMatchObject({ id, appLink: saved.appLink });
  w.file(file, `${start}West,55,2\n`);
  const prev = await call("get", { id });
  expect(prev.stale).toBe(true);
  expect(prev.data).toEqual(p.data);
  await expect(call("create", { source: p.source, spec })).rejects.toThrow("changed");
  const updated = await call("refresh", { id, version });
  expect(updated.data.series[0].values).toEqual([70, 47]);
  expect((await call("get", { id })).data).toEqual(p.data);
  const next = await call("update", { id, version, source: updated.source, spec: updated.spec });
  expect(next.version).toBe(2);
  expect(next.stale).toBe(false);
  await expect(call("update", { id, version, source: updated.source, spec })).rejects.toThrow(
    "changed",
  );
  expect(readFileSync(path, "utf8")).toBe(`${start}West,55,2\n`);
  const clone = await call("duplicate", { id, version: 2 });
  expect(clone.id).not.toBe(id);
  const renamed = await call("rename", { id: clone.id, version: 1, title: "Team trend" });
  expect(renamed.spec.title).toBe("Team trend");
  await call("delete", { id: clone.id, version: 2 });
  expect((await call("list")).length).toBe(1);
  expect(await hasSavedCharts()).toBe(true);
  await call("delete", { id, version: next.version });
  expect(await hasSavedCharts()).toBe(false);
});

test("deep links resolve local selections without exposing a location or starting an action", async () => {
  await using w = await workspace();
  const path = w.file("Data.csv", "Name,Sales\nOne,11\nTwo,21\n");
  const link = await rpc(w.home, { op: "link", kind: "file", path, range: "A2:B3" });
  expect(link.appLink).toStartWith("rowbin://file/");
  expect(link.appLink).not.toContain(w.home);
  expect(link.appLink).not.toContain("Data");
  const resolve = (url: string) => rpc(w.home, { op: "resolveLink", url });
  expect(await resolve(link.appLink)).toMatchObject({ kind: "file", path, range: "A2:B3" });
  await w.restart();
  expect(await resolve(link.appLink)).toMatchObject({ path, range: "A2:B3" });
  for (const url of [
    "rowbin://run/anything",
    `file://${path}`,
    `rowbin://file/../${path}`,
    `${link.appLink}&sql=SELECT`,
    `${link.appLink}&range=Z9`,
    `${link.appLink}#other`,
    link.appLink.replace("file/", "file@file/"),
  ])
    await expect(resolve(url)).rejects.toThrow();
  expect(await rpc(w.home, { op: "jobs" })).toEqual([]);
});

test("chart math respects ranges, gaps, ordering, SQL and limits", async () => {
  await using w = await workspace();
  const path = w.file(
    "Amounts.csv",
    "Region,Cost,Units\nEast,-4,7\nEast,12,1\nWest,3,2\nWest,,4\nSouth,700,1\n",
  );
  const call = chart(w.home);
  const source = { path, range: "A1:C5" };
  for (const [aggregation, values] of Object.entries({
    count: [2, 2],
    sum: [8, 3],
    average: [4, 3],
    min: [-4, 3],
    max: [12, 3],
  })) {
    const out = await call("preview", {
      source,
      spec: { ...spec, x: "Region", sort: "source", aggregation },
    });
    expect(out.data.labels).toEqual(["East", "West"]);
    expect(out.data.series[0].values).toEqual(values);
  }
  const raw = await call("preview", {
    source,
    spec: { type: "line", aggregation: "none", x: "Region", y: ["Cost", "Units"] },
  });
  expect(raw.data.series[0].values).toEqual([-4, 12, 3, null]);
  expect(raw.data.series[1].values).toEqual([7, 1, 2, 4]);
  const sql = {
    sources: [source],
    sql: "SELECT Region, SUM(Cost) AS Amount FROM data GROUP BY Region ORDER BY Region",
  };
  const out = await call("preview", {
    source: sql,
    spec: { x: "Region", y: ["Amount"], aggregation: "none" },
  });
  expect(out.data.series[0].values).toEqual([8, 3]);
  await expect(call("create", { source: { ...sql, limit: 1 } })).rejects.toThrow("truncated");
  await expect(
    call("create", { source, spec: { ...spec, type: "pie", x: "Region", aggregation: "none" } }),
  ).rejects.toThrow("Pie");
  await expect(call("create", { source, spec: { ...spec, x: "Missing" } })).rejects.toThrow(
    "column",
  );
  await expect(
    call("create", { source, spec: { ...spec, x: "Region", type: "evil" } }),
  ).rejects.toThrow("type");
  expect(await call("list")).toEqual([]);
});

test("offline PNG and SVG exports escape labels and render each supported type", async () => {
  await using w = await workspace();
  const path = w.file("Trends.csv", "Team,Cost\n<script>,4\nChairs & tables,3\n");
  const call = chart(w.home);
  for (const type of ["line", "bar", "column", "pie"]) {
    const c = await call("create", {
      source: { path },
      spec: { ...spec, type, title: "<Cafe> & tables" },
    });
    const png = await call("export", { id: c.id, format: "png" });
    expect(png.mime).toBe("image/png");
    const raw = Buffer.from(png.data, "base64");
    expect(raw.toString("ascii", 1, 4)).toBe("PNG");
    expect(raw.readUInt32BE(16)).toBeGreaterThan(900);
    const svg = await call("export", { id: c.id, format: "svg" });
    const escaped = Buffer.from(svg.data, "base64").toString();
    expect(escaped).toContain("<svg");
    expect(escaped).toContain("&lt;Cafe&gt; &amp; tables");
    expect(escaped).not.toContain("<script>");
  }
}, 30000);

test("CLI creates, opens local links, edits and exports without overwriting files", async () => {
  await using w = await workspace();
  const path = w.file("Sales report.csv", "Group,Amount\nNorth,19\nNorth,8\nSouth,5\n");
  const { appLink } = await w.run("link", path, "--range", "A1:B4");
  expect(appLink).toContain("?range=A1:B4");
  expect(await w.run("link", "--resolve", appLink)).toMatchObject({
    kind: "file",
    path,
    range: "A1:B4",
  });
  await expect(w.run("open", `${appLink}&run=yes`)).rejects.toThrow("unavailable");
  const args = [
    "--file",
    path,
    "--x",
    "Group",
    "--y",
    "Amount",
    "--aggregation",
    "sum",
    "--type",
    "bar",
  ];
  const prev = await w.run("chart", "preview", ...args);
  expect(prev.data.series[0].values).toEqual([27, 5]);
  const chart = await w.run("chart", "create", ...args);
  const { id } = chart;
  expect((await w.run("link", "--chart", id)).appLink).toBe(chart.appLink);
  expect((await w.run("chart", "list"))[0].id).toBe(id);
  expect((await w.run("chart", "show", id)).spec.type).toBe("bar");
  expect(
    (await w.run("chart", "update", id, "--version", "1", "--title", "Regions")).spec.title,
  ).toBe("Regions");
  const exported = join(w.home, "out.svg");
  await w.run("chart", "export", id, "--output", exported);
  expect(readFileSync(exported, "utf8")).toContain("Regions");
  await expect(w.run("chart", "export", id, "--output", exported)).rejects.toThrow();
  w.file("Sales report.csv", "Group,Amount\nNorth,1\n");
  const refresh = await w.run("chart", "refresh", id);
  expect(refresh.previewToken).toBeString();
  expect((await w.run("chart", "show", id)).version).toBe(2);
  await expect(w.run("chart", "refresh", id, "--version", "2", "--confirm", "bad")).rejects.toThrow(
    "preview",
  );
  const next = await w.run(
    "chart",
    "refresh",
    id,
    "--version",
    "2",
    "--confirm",
    refresh.previewToken,
  );
  expect(next.data.series[0].values).toEqual([1]);
  expect(next.version).toBe(3);
  await w.run("chart", "delete", id, "--version", "3");
  await expect(w.run("link", "--resolve", chart.appLink)).rejects.toThrow("unavailable");
});

const agent =
  (home: string, id: string) =>
  (name: string, args: Params = {}) =>
    rpc(home, { op: "shareCall", id, tool: `rowbin_${name}`, arguments: args });
test("managed MCP draft links honor grants, versions and separate human approval", async () => {
  await using w = await workspace();
  const root = w.home;
  const path = w.file("Expenses.csv", "Team,Cost\nEast,13\nEast,18\n");
  const save = (policy: Params) => rpc(root, { op: "shareSave", root, client: "custom", policy });
  const grant = await save({ export: "allow" });
  const denied = await save({ export: "deny", propose: "deny" });
  const other = await save({});
  const call = agent(root, grant.id);
  const list = (id: string) =>
    rpc(root, { op: "shareCatalog", id }).then((tools: { name: string }[]) =>
      tools.map((t) => t.name),
    );
  const available = await list(grant.id);
  for (const name of ["create_chart", "update_chart", "list_charts", "export_chart", "get_link"])
    expect(available.filter((n: string) => n === `rowbin_${name}`)).toHaveLength(1);
  expect(await list(denied.id)).not.toContain("rowbin_create_chart");
  expect(await list(denied.id)).not.toContain("rowbin_export_chart");
  const resolve = (url: string) => rpc(root, { op: "resolveLink", url });
  const source = { path: "Expenses.csv", range: "A1:B3" };
  const read = await call("inspect", source);
  expect(await resolve(read.appLink)).toMatchObject({ path, range: source.range });
  expect((await call("get_link", { kind: "file", ...source })).appLink).toBe(read.appLink);
  const draft = await call("create_chart", { source, spec });
  expect(draft.status).toBe("draft");
  expect(JSON.stringify(draft)).not.toContain(root);
  expect(draft.data.series[0].values).toEqual([31]);
  const { id, version } = draft;
  expect(await resolve(draft.appLink)).toMatchObject({ kind: "chart", id });
  expect((await call("list_charts"))[0].appLink).toBe(draft.appLink);
  expect(await agent(root, other.id)("list_charts")).toEqual([]);
  await expect(agent(root, other.id)("get_link", { kind: "chart", id })).rejects.toThrow();
  await expect(agent(root, other.id)("update_chart", { id, version, spec })).rejects.toThrow();
  await expect(agent(root, denied.id)("create_chart", { source, spec })).rejects.toThrow();
  for (const bad of [
    { path },
    { path: "../other.csv" },
    { fileId: "private", ...source },
    { ...source, root: "/" },
    { ...source, rows: [[1, 4]] },
  ]) {
    await expect(call("create_chart", { source: bad, spec })).rejects.toThrow();
  }
  await expect(
    call("create_chart", { source, spec: { ...spec, values: [4, 9] } }),
  ).rejects.toThrow();
  await expect(call("export_chart", { id, format: "svg", destination: path })).rejects.toThrow();
  expect((await call("export_chart", { id, format: "svg" })).mime).toBe("image/svg+xml");
  const local = chart(root);
  const inbox = await rpc(root, { op: "inbox" });
  expect(inbox.charts[0].id).toBe(id);
  expect(inbox.hasSavedCharts).toBe(false);
  const accepted = await local("accept", { id, version });
  expect(accepted.status).toBe("saved");
  expect(await rpc(root, { op: "inbox" })).toMatchObject({ charts: [], hasSavedCharts: true });
  const update = await call("update_chart", {
    id,
    version: accepted.version,
    spec: { title: "Changed" },
  });
  expect(update.status).toBe("draft");
  expect(update.id).not.toBe(id);
  expect((await local("get", { id })).spec.title).toBe(spec.title);
  await local("rename", { id, version: accepted.version, title: "My title" });
  await expect(local("accept", { id: update.id, version: update.version })).rejects.toThrow(
    "new chart",
  );
  expect(
    (await local("accept", { id: update.id, version: update.version, asNew: true })).spec.title,
  ).toBe("Changed");
  const pending = await call("create_chart", { source, spec });
  const proposal = await call("propose", {
    path: source.path,
    revision: read.revision,
    changes: [{ type: "setCell", cell: "A2", value: "West" }],
  });
  expect(await resolve(proposal.appLink)).toMatchObject({ kind: "review", id: proposal.id });
  await rpc(root, { op: "shareRemove", id: grant.id });
  for (const item of [read, draft, pending, proposal])
    await expect(resolve(item.appLink)).rejects.toThrow();
  expect((await local("get", { id })).spec.title).toBe("My title");
  expect((await rpc(root, { op: "inbox" })).charts).toEqual([]);
  expect(readFileSync(path, "utf8")).toContain("East,13");
}, 15000);

test("MCP Ask policy gates chart reads and writes and produces navigable jobs", async () => {
  await using w = await workspace();
  w.file("Cost.csv", "Team,Cost\nWest,13\n");
  const g = await rpc(w.home, {
    op: "shareSave",
    root: w.home,
    client: "custom",
    policy: { propose: "ask" },
  });
  const call = agent(w.home, g.id);
  const pending = await call("create_chart", { source: { path: "Cost.csv" }, spec });
  expect((await rpc(w.home, { op: "resolveLink", url: pending.appLink })).id).toBe(pending.id);
  const job = await w.status(pending.id, "waiting");
  expect(await chart(w.home)("list")).toEqual([]);
  expect((await call("job", { id: pending.id })).appLink).toStartWith("rowbin://review/");
  const approval = job.events.find((e: Params) => e.type === "approval");
  await w.run("approve", job.id, approval.id);
  const done = await w.status(pending.id, "completed");
  expect(done.result.status).toBe("draft");
  expect(done.result.appLink).toStartWith("rowbin://chart/");
  await chart(w.home)("dismiss", { id: done.result.id, version: 1 });
  expect(await chart(w.home)("list")).toEqual([]);
}, 15000);

test("real project and file MCP servers return deep links, never broaden read grants", async () => {
  await using w = await workspace();
  const folder = join(w.home, "Files");
  mkdirSync(folder);
  w.file("Files/Brief.md", "Notes\nTakeaway\n");
  w.file("Files/Cost.csv", "Team,Cost\nEast,15\n");
  const { id } = await w.run("project", "create", "One", "--root", folder, "--wait");
  const serve = (name: string, rest: string[]) => ({
    name,
    enabled: true,
    command: cli,
    args: ["mcp", "serve", "--root", folder, ...rest],
  });
  await w.configure("servers", [serve("project", ["--project", id]), serve("files", [])]);
  const real = async (server: string, tool: string, args: Params = {}, status = "completed") => {
    const job = await w.run(
      "mcp",
      "call",
      server,
      `rowbin_${tool}`,
      "--arguments",
      JSON.stringify(args),
    );
    await w.run("approve", job.id, job.approval.id);
    return (await w.status(job.id, status)).result;
  };
  const resolve = (url: string) => rpc(w.home, { op: "resolveLink", url });
  const data = await real("files", "inspect", { path: "Brief.md", range: "2" });
  expect(await resolve(data.appLink)).toMatchObject({ kind: "file", range: "2", unit: "line" });
  const proposal = await real("files", "propose", {
    path: "Brief.md",
    revision: data.revision,
    changes: [{ type: "appendText", value: "Friday" }],
  });
  const changes = await real("files", "proposals");
  expect(changes.items[0].appLink).toBe(proposal.appLink);
  const file = await real("files", "create_chart", { source: { path: "Cost.csv" }, spec });
  expect(file.status).toBe("draft");
  expect(await resolve(file.appLink)).toMatchObject({ kind: "chart", id: file.id });
  const proj = await real("project", "project");
  expect(await resolve(proj.appLink)).toMatchObject({ kind: "project", id });
  const plot = { x: "kind", aggregation: "count" };
  const draft = await real("project", "create_chart", { source: {}, spec: plot });
  expect(draft.status).toBe("draft");
  expect(draft.data.labels.sort()).toEqual(["csv", "md"]);
  expect((await real("project", "list_charts")).items).toHaveLength(1);
  await real("project", "get_link", { kind: "chart", id: file.id }, "failed");
  await real("files", "create_chart", { source: { project: id }, spec: plot }, "failed");
  const plan = await real("project", "create_view", { view: { name: "Formats", group: "kind" } });
  expect(await resolve(plan.appLink)).toMatchObject({ kind: "review", project: id, id: plan.plan });
  await w.run("project", "decide", id, plan.plan, "accept");
  await expect(resolve(plan.appLink)).rejects.toThrow("unavailable");
  const grant = await rpc(w.home, {
    op: "shareSave",
    root: folder,
    client: "custom",
    projects: [id],
    policy: { read: "deny", projectRead: "allow" },
  });
  const req = agent(w.home, grant.id);
  await expect(req("create_chart", { source: { path: "Cost.csv" }, spec })).rejects.toThrow(
    "denied",
  );
  const d = await req("create_chart", { source: { project: id }, spec: plot });
  expect(d.data.inputRows).toBe(2);
  expect((await req("list_charts", { project: id }))[0].id).toBe(d.id);
  expect(await resolve((await req("get_link", { kind: "project", id })).appLink)).toMatchObject({
    kind: "project",
    id,
  });
  expect((await chart(w.home)("get", { id: draft.id })).stale).toBe(true);
}, 30000);

test("optional chart suggestions share schema only and cannot smuggle in numbers or mutate the library", async () => {
  await using w = await workspace();
  const path = w.file("Private.csv", "Team,Cost\nClassified,80433\nInternal,3699\n");
  let reply: Params = spec;
  using api = endpoint(() => JSON.stringify(reply));
  await w.run("providers", "set", "local", "--url", api.url, "--model", "unit", "--default");
  const suggest = async (status: string) => {
    const job = await rpc(w.home, {
      op: "start",
      mode: "chartSuggest",
      source: { path },
      prompt: "Show totals by team",
    });
    return (await w.status(job.id, status)).result;
  };
  const out = await suggest("completed");
  expect(api.prompts[0]).toContain("Team");
  expect(api.prompts[0]).toContain("Cost");
  for (const hidden of ["80433", "Classified", path, "Private.csv", "Internal"])
    expect(api.prompts[0]).not.toContain(hidden);
  expect(out.spec).toMatchObject(spec);
  expect(out.data).toBeUndefined();
  reply = { ...spec, values: [5, 6] };
  expect((await suggest("failed")).error).toContain("settings");
  reply = { ...spec, x: "Imaginary" };
  expect((await suggest("failed")).error).toContain("column");
  expect(await chart(w.home)("list")).toEqual([]);
}, 20000);

test("SQL chart snapshots require the exact query output, including ordering", async () => {
  await using w = await workspace();
  const path = w.file("Sales.csv", "Team,Cost\nA,1\nB,7\n");
  const sql = "SELECT Team, Cost FROM data ORDER BY Team";
  const result = await w.run("query", sql, "--file", path);
  expect(result.resultHash).toBeString();
  const call = chart(w.home);
  const source = { sources: [{ path }], sql, resultHash: result.resultHash };
  expect((await call("preview", { source, spec })).data.labels).toEqual(["B", "A"]);
  await expect(
    call("preview", { source: { ...source, sql: `${sql} DESC` }, spec }),
  ).rejects.toThrow("changed");
});

test("embedding a saved chart checks project membership and preserves its data revision", async () => {
  await using w = await workspace();
  const create = async (name: string) => {
    const folder = join(w.home, name);
    mkdirSync(folder);
    w.file(`${name}/Test.md`, "Notes");
    return (await w.run("project", "create", name, "--root", folder, "--wait")).id;
  };
  const project = await create("One");
  const other = await create("Two");
  const call = chart(w.home);
  const saved = await call("create", {
    source: { project },
    spec: { x: "kind", aggregation: "count" },
  });
  const embed = async (target: string, chartId: string) => {
    const p = await rpc(w.home, { op: "project", action: "get", project: target });
    return rpc(w.home, {
      op: "project",
      action: "layout",
      project: target,
      version: p.version,
      blocks: [{ type: "savedChart", id: "myplot", chartId }],
    });
  };
  await expect(embed(other, saved.id)).rejects.toThrow("this project");
  await expect(embed(project, "none")).rejects.toThrow("this project");
  expect((await embed(project, saved.id)).layout.blocks[0].chartId).toBe(saved.id);
  expect((await call("get", { id: saved.id })).stale).toBe(false);
  expect(
    (await call("update", { id: saved.id, version: 1, spec: { title: "Total" } })).spec.title,
  ).toBe("Total");
  await call("delete", { id: saved.id, version: 2 });
  await embed(project, saved.id);
}, 15000);
test("accepting an edited agent draft applies exactly the reviewed spec", async () => {
  await using w = await workspace();
  w.file("Costs.csv", "Team,Cost\nA,1\nB,2\n");
  const g = await rpc(w.home, { op: "shareSave", root: w.home, client: "custom" });
  const draft = await agent(w.home, g.id)("create_chart", { source: { path: "Costs.csv" }, spec });
  const saved = await chart(w.home)("accept", {
    id: draft.id,
    version: 1,
    spec: { ...draft.spec, type: "bar", title: "Verified" },
  });
  expect(saved.spec.title).toBe("Verified");
  expect(saved.spec.type).toBe("bar");
});

test("charting pending enrichment columns keeps proposal and file separate", async () => {
  await using w = await workspace();
  const body = "Team,Cost\nEast,2\nWest,6\n";
  const path = w.file("Orders.csv", body);
  using api = endpoint(() => JSON.stringify({ values: { Forecast: "12" }, sources: ["Order"] }));
  await w.run("providers", "set", "local", "--url", api.url, "--model", "unit", "--default");
  const enriched = await w.run("enrich", path, "--fields", "Forecast");
  const { proposalId } = enriched.result;
  expect(proposalId).toBeString();
  const call = chart(w.home);
  const result = await call("create", {
    source: { path, proposalId },
    spec: { ...spec, y: ["Forecast"] },
  });
  expect(result.data.series[0].values).toEqual([12, 12]);
  expect(readFileSync(path, "utf8")).toBe(body);
  expect((await w.run("proposals", "list"))[0].id).toBe(proposalId);
  expect(enriched.result.sourceIndex).toBe(1);
  const sql = "SELECT SUM(Forecast) AS Total,Team FROM data GROUP BY Team";
  const query = await w.run("query", sql, "--file", path, "--proposal-id", proposalId);
  const fromSql = await call("create", {
    source: { sources: [{ path }], sql, resultHash: query.resultHash, proposalId },
    spec: { x: "Team", y: ["Total"] },
  });
  expect(fromSql.data.series[0].values).toEqual([12, 12]);
  await expect(call("preview", { source: { path, proposalId, range: "A1:B2" } })).rejects.toThrow(
    "selection",
  );
  await w.run("reject", proposalId);
  const saved = await call("get", { id: result.id });
  expect(saved.stale).toBe(true);
  expect(saved.data).toEqual(result.data);
  await expect(call("refresh", { id: result.id, version: result.version })).rejects.toThrow(
    "enrichment",
  );
});

test("links track managed moves, refuse cross-profile guesses and preserve chart sources", async () => {
  await using w = await workspace();
  await using second = await workspace();
  const path = w.file("Old name.csv", "Team,Cost\nA,12\nB,31\n");
  const c = await chart(w.home)("create", { source: { path }, spec });
  const link = await w.run("link", path, "--range", "a2:b3");
  expect(link.appLink).toBe((await w.run("link", path, "--range", "A2:B3")).appLink);
  await expect(second.run("link", "--resolve", link.appLink)).rejects.toThrow("unavailable");
  const g = await rpc(w.home, {
    op: "shareSave",
    root: w.home,
    client: "custom",
    policy: { move: "allow" },
  });
  const req = agent(w.home, g.id);
  const external = await req("get_link", { kind: "file", path: "Old name.csv", range: "A2:B3" });
  expect(external.appLink).not.toBe(link.appLink);
  const revision = (await w.run("status", path)).revision;
  await req("move", { path: "Old name.csv", revision, to: "Moved.csv" });
  const moved = join(w.home, "Moved.csv");
  for (const u of [link, external])
    expect((await w.run("link", "--resolve", u.appLink)).path).toBe(moved);
  const chartItem = await chart(w.home)("get", { id: c.id });
  expect(chartItem.source.path).toBe(moved);
  expect(chartItem.stale).toBe(false);
  w.file("Old name.csv", "Team,Cost\nWrong,10\n");
  expect((await w.run("link", "--resolve", link.appLink)).path).toBe(moved);
  await rpc(w.home, { ...g, op: "shareSave", policy: { ...g.policy, read: "deny" } });
  await expect(w.run("link", "--resolve", external.appLink)).rejects.toThrow("changed");
  expect((await w.run("link", "--resolve", link.appLink)).path).toBe(moved);
  await expect(w.run("link", moved, "--range", "Z99:Z200")).rejects.toThrow("outside");
}, 15000);
test("typed bookmarks support PDF pages, Word paragraphs and workbook ranges without sharing paths", async () => {
  await using w = await workspace();
  const pdf = join(w.home, "Private.pdf");
  copyFileSync(join(import.meta.dir, "fixtures/reader.pdf"), pdf);
  const doc = join(w.home, "Letter.docx");
  const book = join(w.home, "Budget.xlsx");
  await w.run("new", doc);
  await w.run("new", book);
  const page = await w.run("link", pdf, "--page", "2");
  const part = await w.run("link", doc, "--paragraph", "1");
  const range = await w.run("link", book, "--sheet", "Sheet1", "--range", "A1:C5");
  expect(JSON.stringify([page, part, range])).not.toContain(w.home);
  expect(range.appLink).not.toContain("Sheet1");
  expect((await w.run("link", "--resolve", page.appLink)).page).toBe(2);
  expect(await w.run("link", "--resolve", part.appLink)).toMatchObject({
    unit: "paragraph",
    range: "1",
  });
  expect(await w.run("link", "--resolve", range.appLink)).toMatchObject({
    sheet: "Sheet1",
    range: "A1:C5",
  });
  for (const [path, flag, value] of [
    [doc, "--page", "1"],
    [pdf, "--page", "9999"],
    [book, "--range", "XFE1"],
    [book, "--sheet", "Not here"],
    [doc, "--paragraph", "9999"],
  ])
    await expect(w.run("link", path, flag, value)).rejects.toThrow();
}, 15000);

test("shared charts need a readable source while local saved copies remain available", async () => {
  await using w = await workspace();
  const file = w.file("Expenses.csv", "Team,Cost\nEast,7\nWest,9\n");
  const grant = await rpc(w.home, {
    op: "shareSave",
    root: w.home,
    client: "custom",
    policy: { export: "allow" },
  });
  const remote = agent(w.home, grant.id);
  const draft = await remote("create_chart", { source: { path: "Expenses.csv" }, spec });
  const { id, version } = draft;
  await chart(w.home)("accept", { id, version });
  renameSync(file, join(w.home, "Unlinked.csv"));
  expect(await remote("list_charts")).toEqual([]);
  await expect(remote("export_chart", { id, format: "svg" })).rejects.toThrow();
  await expect(w.run("link", "--resolve", draft.appLink)).rejects.toThrow();
  const saved = await chart(w.home)("get", { id });
  expect(saved.stale).toBe(true);
  expect(saved.data.series[0].values).toEqual([9, 7]);
  expect((await w.run("link", "--resolve", saved.appLink)).id).toBe(id);
});
test("local review can chart managed enrichment while retaining its exact grant and row binding", async () => {
  await using w = await workspace();
  const body = "Team,Cost\nEast,2\nWest,6\n";
  const path = w.file("Orders.csv", body);
  using api = endpoint(() => JSON.stringify({ values: { Forecast: "8" } }));
  await w.run("providers", "set", "local", "--url", api.url, "--model", "unit", "--default");
  const grant = await rpc(w.home, { op: "shareSave", root: w.home, client: "custom" });
  const other = await rpc(w.home, { op: "shareSave", root: w.home, client: "custom" });
  const remote = agent(w.home, grant.id);
  const pending = await remote("enrich", {
    path: "Orders.csv",
    range: "A1:B3",
    fields: ["Forecast"],
  });
  const preview = await w.status(pending.id, "waiting");
  await w.run("approve", pending.id, preview.events.at(-1).id);
  const { proposalId } = (await w.status(pending.id, "completed")).result;
  const reviewed = await remote("job", { id: pending.id });
  expect(reviewed.appLink).toStartWith("rowbin://activity/");
  expect(reviewed.result.reviewLink).toStartWith("rowbin://review/");
  expect((await w.run("link", "--resolve", reviewed.result.reviewLink)).id).toBe(proposalId);
  const call = chart(w.home);
  const style = { ...spec, y: ["Forecast"] };
  const source = { path, proposalId, range: "A1:B3" };
  const draft = await remote("create_chart", {
    source: { ...source, path: "Orders.csv" },
    spec: style,
  });
  await expect(
    agent(w.home, other.id)("create_chart", {
      source: { ...source, path: "Orders.csv" },
      spec: style,
    }),
  ).rejects.toThrow();
  const saved = await call("create", { source, spec: style });
  expect(saved.data.series[0].values).toEqual([8, 8]);
  const edited = await call("accept", {
    id: draft.id,
    version: draft.version,
    spec: { ...style, type: "bar" },
  });
  expect(edited.spec.type).toBe("bar");
  const sql = "SELECT Team,SUM(Forecast) AS Forecast FROM data GROUP BY Team";
  expect((await call("preview", { source: { ...source, sql }, spec: style })).data).toEqual(
    saved.data,
  );
  await expect(
    call("preview", { source: { ...source, range: "A1:B2" }, spec: style }),
  ).rejects.toThrow();
  await rpc(w.home, { op: "shareRemove", id: grant.id });
  await expect(call("refresh", { id: saved.id, version: saved.version })).rejects.toThrow();
  expect((await call("get", { id: saved.id })).stale).toBe(true);
  expect(readFileSync(path, "utf8")).toBe(body);
}, 15000);

test("grouping keeps blank categories separate and puts gaps last in both sort directions", async () => {
  await using w = await workspace();
  const path = w.file("Missing.csv", "Team,Cost\nUnassigned,8\n,7\nNorth,\nEast,12\n,3\n");
  const call = chart(w.home);
  for (const sort of ["valueAsc", "valueDesc"]) {
    const result = await call("preview", { source: { path }, spec: { ...spec, sort } });
    expect(result.data.series[0].values).toEqual(
      sort === "valueAsc" ? [8, 10, 12, null] : [12, 10, 8, null],
    );
    expect(new Set(result.data.labels).size).toEqual(4);
    expect(result.data.labels.at(-1)).toBe("North");
  }
});
test("automatic charts prefer readable groups on long tables and retain integral count ticks", async () => {
  await using w = await workspace();
  const path = w.file(
    "Stats.csv",
    "Record,Team,Cost\n" +
      Array.from({ length: 10101 }, (_, i) => `Order-${i},${i % 2 ? "A" : "B"},27\n`).join(""),
  );
  const call = chart(w.home);
  const automatic = await call("preview", { source: { path } });
  expect(automatic.spec).toMatchObject({ x: "Team", y: ["Cost"], aggregation: "sum" });
  expect(automatic.data.series[0].values).toEqual([136377, 136350]);
  const small = await call("preview", {
    source: { path, range: "A1:C4" },
    spec: { x: "Team", aggregation: "count" },
  });
  expect(Buffer.from(small.svg, "base64").toString()).not.toMatch(/>\d+\.\d+<\/text>/);
  const negative = w.file("Neg.csv", "Team,Cost\nWest,-80\nEast,9450\n");
  const svg = Buffer.from(
    (await call("preview", { source: { path: negative }, spec })).svg,
    "base64",
  ).toString();
  expect(svg).toContain(">10,000</text>");
  expect(svg).toContain(">0</text>");
  expect(svg).not.toMatch(/NaN|inf/);
});

const localUrl = process.env.ROWBIN_LOCAL_TOOL_URL;
const localModel = process.env.ROWBIN_LOCAL_TOOL_MODEL;
test.skipIf(!localUrl || !localModel)(
  "opt-in local model configures a verified chart without writing a snapshot",
  async () => {
    if (!localUrl || !localModel) throw Error("Set both local model variables");
    expect(["localhost", "127.0.0.1", "[::1]"]).toContain(new URL(localUrl).hostname);
    await using w = await workspace();
    const path = w.file("Orders.csv", "Region,Sales\nWest,32\nEast,61\nWest,12\n");
    await w.run(
      "providers",
      "set",
      "offline",
      "--url",
      localUrl,
      "--model",
      localModel,
      "--default",
    );
    const pending = await rpc(w.home, {
      op: "start",
      mode: "chartSuggest",
      source: { path },
      prompt:
        "Make a bar chart of summed Sales by Region. Sort highest first. Use aggregation sum and sort valueDesc.",
    });
    const out = await w.status(pending.id, "completed");
    expect(out.result.spec).toMatchObject({
      x: "Region",
      y: ["Sales"],
      type: "bar",
      aggregation: "sum",
      sort: "valueDesc",
    });
    const preview = await chart(w.home)("preview", out.result);
    expect(preview.data.labels).toEqual(["East", "West"]);
    expect(preview.data.series[0].values).toEqual([61, 44]);
    expect(await chart(w.home)("list")).toEqual([]);
  },
  120000,
);

test("MCP can bind charts to an exact query result and rejects mismatches", async () => {
  await using w = await workspace();
  w.file("Orders.csv", "Team,Cost\nEast,33\nWest,14\n");
  const g = await rpc(w.home, { op: "shareSave", root: w.home, client: "custom" });
  const remote = agent(w.home, g.id);
  const sql = "SELECT Team,Cost FROM data ORDER BY Team";
  const source = { path: "Orders.csv", sql };
  const result = await remote("query", source);
  expect(result.resultHash).toBeString();
  expect(result.appLink).toStartWith("rowbin://file/");
  const bound = { ...source, resultHash: result.resultHash };
  const draft = await remote("create_chart", { source: bound, spec });
  expect(draft.data.series[0].values).toEqual([33, 14]);
  await expect(
    remote("create_chart", { source: { ...bound, sql: `${sql} DESC` }, spec }),
  ).rejects.toThrow("changed");
  await expect(
    remote("create_chart", { source: { path: source.path, resultHash: result.resultHash }, spec }),
  ).rejects.toThrow();
  expect(await remote("list_charts")).toHaveLength(1);
});
