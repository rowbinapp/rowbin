import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { cli, endpoint, until, workspace } from "./service";

const companies =
  "Name,Region,Private\nBay,DE,secret-one\nClear,UK,secret-two\nReed,DE,secret-three\n";
const filter = "SELECT _row FROM data WHERE Region = 'DE' ORDER BY _row";
const query = { action: "rowbin_query", sql: filter, selectFor: 1 };
const enrich = {
  action: "rowbin_enrich",
  source: 1,
  fields: ["Industry"],
  prompt: "Assign one industry per company",
};
const jobAction = (s: string, key: string) =>
  s
    .split("Result: ")
    .at(-1)
    ?.match(new RegExp(`"${key}":"([^"]+)"`))?.[1];

test("one Ask chooses built-ins, confirms selected rows, then queries the pending version", async () => {
  await using w = await workspace();
  const path = w.file("Companies.csv", companies);
  const requested: string[] = [];
  using api = endpoint((prompt) => {
    if (prompt.includes("Fill these fields:")) {
      requested.push(prompt);
      return JSON.stringify({ values: { Industry: "Software" }, sources: ["catalog"] });
    }
    switch (prompt.split("Previous action:").length) {
      case 1:
        return JSON.stringify(query);
      case 2:
        return JSON.stringify({ ...enrich, selectionId: jobAction(prompt, "selectionId") });
      case 3:
        return JSON.stringify({
          action: "rowbin_query",
          sql: "SELECT Industry, count(*) FROM data WHERE Industry IS NOT NULL GROUP BY Industry",
          proposalId: jobAction(prompt, "proposalId"),
        });
      default:
        return "Two companies in software";
    }
  });
  await w.run("providers", "set", "local", "--url", api.url, "--model", "demo", "--default");
  const pending = await w.run(
    "ask",
    "Classify German companies then count by industry",
    "--file",
    path,
    "--range",
    "A1:B4",
  );
  expect(pending.status).toBe("waiting");
  expect(pending.approval.action).toMatchObject({
    kind: "Enrichment",
    path,
    rows: 2,
    fields: ["Industry"],
    sql: filter,
    provider: "local",
    model: "demo",
  });
  expect(pending.approval.action.selectionId).toBeString();
  expect(requested).toHaveLength(0);
  expect(api.prompts[0]).toContain("rowbin_enrich");
  expect(api.prompts[0]).toContain("rowbin_query");
  await w.run("approve", pending.id, pending.approval.id);
  const { result } = await w.status(pending.id, "completed");
  expect(result.evidence[1].rows).toEqual([["Software", 2]]);
  expect(result.enrichments[0].rows.map((row: { row: number }) => row.row)).toEqual([2, 4]);
  expect(result.proposals).toHaveLength(1);
  expect(jobAction(api.prompts[1], "selectionId")).toMatch(/^s\d+$/);
  expect(jobAction(api.prompts.at(-2) ?? "", "proposalId")).toMatch(/^p\d+$/);
  expect(result.evidence[0].selectionId).toBe(pending.approval.action.selectionId);
  expect(result.evidence[1].proposalId).toBe(result.proposals[0]);
  expect(api.prompts.join(" ")).not.toContain(pending.approval.action.selectionId);
  expect(api.prompts.join(" ")).not.toContain(result.proposals[0]);
  expect(requested).toHaveLength(2);
  expect(requested[0]).toContain("Bay");
  expect(requested[1]).toContain("Reed");
  expect(requested.join(" ")).not.toMatch(/Clear|secret-/);
  expect(api.prompts.join(" ")).not.toContain("secret-");
  expect(readFileSync(path, "utf8")).toBe(companies);
  await expect(w.run("query", "SELECT Industry FROM data", "--file", path)).rejects.toThrow();
  const [proposal] = await w.run("proposals", "list");
  expect(proposal.preview.map((e: { at: string }) => e.at)).toEqual(["D1", "D2", "D4"]);
  await w.run("apply", proposal.id);
  expect((await w.run("query", "SELECT count(Industry) FROM data", "--file", path)).rows).toEqual([
    [2],
  ]);
  expect(readFileSync(path, "utf8")).toBe(companies);
}, 20000);

test("selection IDs cannot cross files, revisions or projections, even when used by the CLI", async () => {
  await using w = await workspace();
  const path = w.file("A.csv", companies);
  const copy = w.file("B.csv", companies);
  using api = endpoint(() => JSON.stringify({ values: { Sector: "Sales" } }));
  await w.run("providers", "set", "local", "--url", api.url, "--model", "m", "--default");
  const select = (sql: string) =>
    w.run("query", sql, "--file", path, "--range", "A1:B4", "--select-for", "1");
  await expect(select("SELECT _row FROM data WHERE 0")).rejects.toThrow("No matching rows");
  await expect(select("SELECT 9 AS _row")).rejects.toThrow("outside");
  await expect(select("SELECT Name FROM data")).rejects.toThrow("_row");
  const id = (await select(filter)).selectionId;
  const use = (file: string, r: string) =>
    w.run("enrich", file, "--range", r, "--fields", "Sector", "--selection-id", id);
  await expect(use(copy, "A1:B4")).rejects.toThrow("scope");
  await expect(use(path, "A1:A2")).rejects.toThrow("scope");
  const result = await use(path, "A1:B4");
  const ref = result.result.proposalId;
  expect(api.prompts).toHaveLength(2);
  expect(
    (
      await w.run(
        "query",
        "SELECT count(Sector) FROM data",
        "--file",
        path,
        "--range",
        "A1:B4",
        "--proposal-id",
        ref,
      )
    ).rows,
  ).toEqual([[2]]);
  await expect(
    w.run("query", "SELECT * FROM data", "--file", copy, "--range", "A1:B4", "--proposal-id", ref),
  ).rejects.toThrow("scope");
  await w.run("reject", ref);
  await expect(
    w.run("query", "SELECT * FROM data", "--file", path, "--range", "A1:B4", "--proposal-id", ref),
  ).rejects.toThrow("not found");
  writeFileSync(path, `${companies}New,DE,x\n`);
  await expect(use(path, "A1:B4")).rejects.toThrow("changed");
  expect(api.prompts).toHaveLength(2);
}, 20000);

test("enrichment denial stops row calls, recursion and provider substitution are blocked", async () => {
  await using w = await workspace();
  const file = w.file("Input.csv", companies);
  let mode = "deny";
  using api = endpoint(() =>
    JSON.stringify(mode === "inject" ? { ...enrich, provider: "other" } : enrich),
  );
  await w.run("providers", "set", "local", "--url", api.url, "--model", "test", "--default");
  const run = () => w.run("ask", "Classify", "--file", file);
  const first = await run();
  await w.run("approve", first.id, first.approval.id, "--deny");
  expect((await w.status(first.id, "failed")).result.error).toContain("declined");
  expect(api.prompts).toHaveLength(1);
  mode = "inject";
  await expect(run()).rejects.toThrow("declared tool inputs");
  mode = "recursive";
  const next = await run();
  await w.run("approve", next.id, next.approval.id);
  expect((await w.status(next.id, "failed")).result.error).toContain("isn't available");
  expect(await w.run("proposals", "list")).toEqual([]);
}, 18000);

test("an interrupted chain resumes its tool step and never repeats a completed row", async () => {
  await using w = await workspace();
  const path = w.file("Names.csv", "Name\nA\nB\nC\n");
  let stall: (value: string) => void = () => {};
  let turns = 0,
    a = 0,
    b = 0;
  using api = endpoint((prompt) => {
    if (prompt.includes("Fill these fields:")) {
      if (prompt.includes("Row 2:")) a++;
      if (prompt.includes("Row 3:") && ++b === 1)
        return new Promise<string>((resolve) => {
          stall = resolve;
        });
      return JSON.stringify({ values: { Industry: "Food" } });
    }
    turns++;
    if (turns === 1)
      return JSON.stringify({ ...query, sql: "SELECT _row FROM data WHERE _row <= 3" });
    if (turns === 2)
      return JSON.stringify({ ...enrich, selectionId: jobAction(prompt, "selectionId") });
    if (turns === 3)
      return JSON.stringify({
        action: "rowbin_query",
        proposalId: jobAction(prompt, "proposalId"),
        sql: "SELECT count(Industry) FROM data",
      });
    return "Ready";
  });
  await w.run("providers", "set", "test", "--url", api.url, "--model", "x", "--default");
  const pending = await w.run("ask", "Classify", "--file", path);
  try {
    await w.run("approve", pending.id, pending.approval.id);
    await until(
      async () => b,
      (n) => n === 1,
    );
    await w.run("cancel", pending.id);
    await w.status(pending.id, "cancelled");
    await w.restart();
    const resumed = await w.run("resume", pending.id);
    expect(resumed.approval.action.selectionId).toBe(pending.approval.action.selectionId);
    expect(resumed.approval.action.rowNumbers).toEqual([2, 3]);
    await w.run("approve", pending.id, resumed.approval.id);
    const { result } = await w.status(pending.id, "completed");
    expect(result.answer).toBe("Ready");
    expect(result.evidence.at(-1).rows).toEqual([[2]]);
    expect([turns, a, b]).toEqual([4, 1, 2]);
    expect(await w.run("proposals", "list")).toHaveLength(1);
  } finally {
    stall("");
  }
}, 25000);

test("real stdio MCP tools select, enrich after local approval, and query proposed cells under one root", async () => {
  await using w = await workspace();
  const path = w.file("Customers.csv", companies);
  using api = endpoint(() =>
    JSON.stringify({ values: { Industry: "Services" }, sources: ["User data"] }),
  );
  await w.run("providers", "set", "local", "--url", api.url, "--model", "m", "--default");
  await w.configure("servers", [
    { name: "broker", command: cli, args: ["mcp", "serve", "--root", w.home], enabled: true },
  ]);
  async function call(name: string, args: object, expectStatus = "completed") {
    const job = await w.run(
      "mcp",
      "call",
      "broker",
      `rowbin_${name}`,
      "--arguments",
      JSON.stringify({ path: "Customers.csv", range: "A1:B4", ...args }),
    );
    await w.run("approve", job.id, job.approval.id);
    return (await w.status(job.id, expectStatus)).result;
  }
  await w.configure("templates", [
    { name: "Private", action: "ask", context: "table", instructions: "A local review checklist" },
  ]);
  for (const key of ["template", "skill", "skillInstructions"]) {
    const denied = await call("ask", { prompt: "Review", [key]: "Private" }, "failed");
    expect(denied.error).toContain("Unsupported argument");
    expect(denied.error).not.toContain("local review checklist");
  }
  const choice = await call("query", { sql: filter, selectFor: 1, limit: 1 });
  expect(choice.rows).toEqual([[2]]);
  expect(choice.selectedRows).toEqual(2);
  expect(choice.truncated).toBe(true);
  await expect(
    w.run(
      "enrich",
      path,
      "--range",
      "A1:B4",
      "--fields",
      "Industry",
      "--selection-id",
      choice.selectionId,
    ),
  ).rejects.toThrow("scope");
  const pending = await call("enrich", { fields: ["Industry"], selectionId: choice.selectionId });
  const preview = await w.status(pending.id, "waiting");
  const approval = preview.events.at(-1);
  expect(approval.action).toMatchObject({
    kind: "Enrichment",
    rows: 2,
    rowNumbers: [2, 4],
    fields: ["Industry"],
    sql: filter,
  });
  expect(api.prompts).toHaveLength(0);
  await w.run("approve", pending.id, approval.id);
  const result = (await w.status(pending.id, "completed")).result;
  expect(result.proposalId).toBeString();
  expect(api.prompts).toHaveLength(2);
  expect(api.prompts.join(" ")).not.toMatch(/Clear|secret-/);
  const agg = {
    sql: "SELECT Industry,count(*) FROM data WHERE Industry IS NOT NULL GROUP BY Industry",
    proposalId: result.proposalId,
  };
  expect((await call("query", agg)).rows).toEqual([["Services", 2]]);
  await call("query", { ...agg, range: "A1:C4" }, "failed");
  await call("query", { ...agg, sql: "SELECT Private FROM data" }, "failed");
  await call("query", { ...agg, path: "../Customers.csv" }, "failed");
  expect(readFileSync(path, "utf8")).toBe(companies);
}, 30000);

test("Chat preserves selection scope on omitted handles, blocks duplicate runs and grounds URL references", async () => {
  await using w = await workspace();
  const file = w.file(
    "companies.csv",
    "Name,Region,Website\nBay,DE,https://example.org/bay\nClear,UK,https://example.org/clear\n",
  );
  const actions = [
    {
      action: "mcp",
      server: "rowbin",
      tool: "rowbin_query",
      arguments: { selectFor: 1, sql: filter },
    },
    { ...enrich },
    { ...enrich },
    {
      action: "query",
      sql: "SELECT Industry FROM data WHERE Industry IS NOT NULL",
      proposalId: "last",
    },
  ];
  using api = endpoint((prompt) => {
    if (prompt.includes("Fill these fields:"))
      return JSON.stringify({
        values: { Industry: "Food" },
        sources: ["https://example.org/bay", "https://invention.invalid", "Row 2", null],
      });
    return JSON.stringify(actions.shift() ?? { answer: "Ready to review." });
  });
  await w.run("providers", "set", "test", "--url", api.url, "--model", "x", "--default");
  const pending = await w.run("ask", "For DE rows only, classify and count.", "--file", file);
  expect(pending.approval.action).toMatchObject({ rows: 1, rowNumbers: [2], sql: filter });
  await w.run("approve", pending.id, pending.approval.id);
  const done = await w.status(pending.id, "completed");
  expect(done.result.proposals).toHaveLength(1);
  expect(done.result.enrichments[0].rows[0]).toMatchObject({
    row: 2,
    values: { Industry: "Food" },
    sources: ["https://example.org/bay", "Row 2"],
    omittedSources: 2,
  });
  expect(done.result.evidence.at(-1).rows).toEqual([["Food"]]);
  expect(api.prompts.filter((p) => p.includes("Fill these fields:"))).toHaveLength(1);
  expect(api.prompts.join(" ")).not.toContain("invention.invalid");
}, 15000);

test("failed selections cannot turn into full table enrichment and a row agent cannot inspect siblings", async () => {
  await using w = await workspace();
  const file = w.file("names.csv", companies);
  const steps: object[] = [
    { ...query, sql: "SELECT _row FROM data WHERE 0" },
    enrich,
    { answer: "No matches." },
  ];
  using api = endpoint(() => JSON.stringify(steps.shift() ?? { action: "inspect", source: 1 }));
  await w.run("providers", "set", "local", "--url", api.url, "--model", "m", "--default");
  const done = await w.run("ask", "Find and enrich matching rows", "--file", file);
  expect(done.result.answer).toBe("No matches.");
  expect(api.prompts[2]).toContain("Selection missing");
  expect(done.result.proposals).toEqual([]);
  const id = (await w.run("query", filter, "--file", file, "--select-for", "1")).selectionId;
  await expect(w.run("enrich", file, "--fields", "Industry", "--selection-id", id)).rejects.toThrow(
    "isn't available",
  );
  expect(api.prompts.at(-1)).not.toContain("Clear");
  expect(await w.run("proposals", "list")).toEqual([]);
}, 15000);

test("malformed filter targets block enrichment until the agent captures a fresh selection", async () => {
  await using w = await workspace();
  const file = w.file("Suppliers.csv", companies);
  const steps: object[] = [
    { ...query, selectFor: "1" },
    enrich,
    { ...query, selectFor: 2 },
    enrich,
    { ...query, selectFor: 0 },
    { action: "rowbin_query", sql: "SELECT count(*) FROM data" },
    enrich,
    query,
    enrich,
  ];
  using api = endpoint(() => JSON.stringify(steps.shift() ?? { answer: "Done" }));
  await w.run("providers", "set", "local", "--url", api.url, "--model", "m", "--default");
  const pending = await w.run("ask", "Classify only German companies", "--file", file);
  expect(pending.approval.action).toMatchObject({ rows: 2, rowNumbers: [2, 4], sql: filter });
  expect(api.prompts).toHaveLength(9);
  expect(api.prompts.at(-1)?.match(/Selection missing/g)).toHaveLength(3);
  await w.run("approve", pending.id, pending.approval.id, "--deny");
  expect((await w.status(pending.id, "failed")).result.error).toContain("declined");
  expect(api.prompts).toHaveLength(9);
}, 15000);

test("a repeating model cannot rerun the same successful SQL or lose its evidence", async () => {
  await using w = await workspace();
  const file = w.file("Suppliers.csv", companies);
  let stop = false;
  using api = endpoint((prompt) =>
    stop && prompt.includes("already ran")
      ? "There are no matches."
      : JSON.stringify({ action: "query", sql: "SELECT _row FROM data WHERE 0" }),
  );
  await w.run("providers", "set", "local", "--url", api.url, "--model", "m", "--default");
  const ask = () => w.run("ask", "Find empty results", "--file", file);
  const stalled = await ask();
  expect(stalled.result.partial).toBe(true);
  expect(stalled.result.answer).toContain("repeated");
  expect(stalled.result.evidence).toHaveLength(1);
  expect(stalled.result.evidence[0].rows).toEqual([]);
  expect(api.prompts).toHaveLength(3);
  expect(
    (await w.run("job", stalled.id)).events.filter((e: { type: string }) => e.type === "tool"),
  ).toHaveLength(1);
  stop = true;
  const retried = await ask();
  expect(retried.result.answer).toBe("There are no matches.");
  expect(retried.result.evidence).toHaveLength(1);
  expect(api.prompts).toHaveLength(6);
}, 15000);

test("an unrecognized selection reference must be corrected before enrichment", async () => {
  await using w = await workspace();
  const file = w.file("Suppliers.csv", companies);
  const steps = [
    query,
    { ...enrich, selectionId: "truncated-id" },
    enrich,
    query,
    { ...enrich, selectionId: "last" },
  ];
  using api = endpoint(() => JSON.stringify(steps.shift() ?? { answer: "Done" }));
  await w.run("providers", "set", "local", "--url", api.url, "--model", "m", "--default");
  const pending = await w.run("ask", "Classify only German companies", "--file", file);
  expect(pending.approval.action).toMatchObject({ rows: 2, rowNumbers: [2, 4], sql: filter });
  expect(api.prompts).toHaveLength(5);
  expect(api.prompts.at(-1)?.match(/Selection missing/g)).toHaveLength(2);
  await w.run("approve", pending.id, pending.approval.id, "--deny");
  await w.status(pending.id, "failed");
  expect(await w.run("proposals", "list")).toEqual([]);
}, 15000);

test("one Chat run can enrich separate targets with independent row checkpoints and approvals", async () => {
  await using w = await workspace();
  const first = w.file("first.csv", "Name\nAlder\n");
  const second = w.file("second.csv", "Name\nBasil\n");
  const steps: object[] = [
    enrich,
    { ...enrich, source: 2 },
    { action: "query", sql: "SELECT Industry FROM data2", proposalId: "last" },
  ];
  using api = endpoint((prompt) => {
    if (prompt.includes("Fill these fields:")) {
      return JSON.stringify({
        values: { Industry: prompt.includes("Alder") ? "Furniture" : "Food" },
      });
    }
    return JSON.stringify(steps.shift() ?? { answer: "Two proposals available." });
  });
  await w.run("providers", "set", "local", "--url", api.url, "--model", "m", "--default");
  const pending = await w.run("ask", "Classify both files", "--file", first, "--file", second);
  expect(pending.approval.action.path).toBe(first);
  await w.run("approve", pending.id, pending.approval.id);
  const next = await until(
    () => w.run("job", pending.id),
    (j) => j.status === "waiting" && j.events.at(-1).id !== pending.approval.id,
  );
  const approval = next.events.at(-1);
  expect(approval.action.path).toBe(second);
  await w.run("approve", pending.id, approval.id);
  const { result } = await w.status(pending.id, "completed");
  expect(result.enrichments).toHaveLength(2);
  expect(result.enrichments[0].rows[0].values.Industry).toBe("Furniture");
  expect(result.enrichments[1].rows[0].values.Industry).toBe("Food");
  expect(result.evidence.at(-1).rows).toEqual([["Food"]]);
  expect(new Set(result.proposals).size).toBe(2);
  expect(api.prompts.filter((p) => p.includes("Fill these fields:"))).toHaveLength(2);
}, 15000);

test("the linked lookup table is rechecked after review, before any paid row request", async () => {
  await using w = await workspace();
  const file = w.file("Customers.csv", companies);
  const scope = w.file("Regions.csv", "Code\nDE\n");
  const sql = "SELECT data._row FROM data JOIN data2 ON Region=Code";
  using api = endpoint((prompt) =>
    JSON.stringify(prompt.includes("Previous action:") ? enrich : { ...query, sql }),
  );
  await w.run("providers", "set", "local", "--url", api.url, "--model", "m", "--default");
  const pending = await w.run(
    "ask",
    "Classify matching companies",
    "--file",
    file,
    "--file",
    scope,
  );
  expect(pending.approval.action.rowNumbers).toEqual([2, 4]);
  writeFileSync(scope, "Code\nUK\n");
  await w.run("approve", pending.id, pending.approval.id);
  expect((await w.status(pending.id, "failed")).result.error).toContain("changed");
  expect(api.prompts).toHaveLength(2);
  expect(await w.run("proposals", "list")).toEqual([]);
}, 15000);

test("a new Chat turn can analyze the pending columns only in the same thread, provider and projection", async () => {
  await using w = await workspace();
  const path = w.file("leads.csv", companies);
  let phase = 0;
  let proposalId = "";
  using api = endpoint((prompt) => {
    if (prompt.includes("Fill these fields:"))
      return JSON.stringify({ values: { Industry: "Software" }, sources: ["Row data"] });
    if (prompt.includes("Previous action:")) return "Done";
    if (phase === 0) return JSON.stringify(enrich);
    return JSON.stringify({
      action: "rowbin_query",
      proposalId: phase === 1 ? "last" : proposalId,
      sql: "SELECT count(Industry) FROM data",
    });
  });
  await w.run("providers", "set", "chat", "--url", api.url, "--model", "one", "--default");
  const pending = await w.run("ask", "Add industry", "--file", path, "--range", "A1:B4");
  await w.run("approve", pending.id, pending.approval.id);
  const initial = await w.status(pending.id, "completed");
  proposalId = initial.result.enrichments[0].proposalId;
  const ask = (thread: string, range = "A1:B4", model = "one") =>
    w.run(
      "ask",
      "Count proposed industries",
      "--file",
      path,
      "--range",
      range,
      "--thread",
      thread,
      "--model",
      model,
    );
  phase = 1;
  const follow = await ask(initial.thread);
  expect(follow.result.evidence[0].rows).toEqual([[3]]);
  expect(api.prompts.at(-2)).toContain('"proposalId":"p1"');
  expect(api.prompts.at(-2)).not.toContain(proposalId);
  phase = 2;
  for (const [thread, range, model] of [
    ["other", "A1:B4", "one"],
    [initial.thread, "A1:A3", "one"],
    [initial.thread, "A1:B4", "two"],
  ]) {
    const blocked = await ask(thread, range, model);
    expect(blocked.result.evidence).toHaveLength(0);
    expect(api.prompts.at(-2)).not.toContain('"proposalId":"p1"');
    expect(api.prompts.at(-2)).not.toContain(proposalId);
  }
  await w.run("reject", proposalId);
  expect((await ask(initial.thread)).result.evidence).toHaveLength(0);
  expect(api.prompts.at(-2)).not.toContain('"proposalId":"p1"');
  expect(api.prompts.at(-2)).not.toContain(proposalId);
  expect(readFileSync(path, "utf8")).toBe(companies);
}, 20000);

test("direct enrichment with --preview cannot start before approval", async () => {
  await using w = await workspace();
  const file = w.file("Rows.csv", "Name\nAlder\n");
  using api = endpoint(() => JSON.stringify({ values: { Industry: "Food" } }));
  await w.run("providers", "set", "local", "--url", api.url, "--model", "x", "--default");
  const pending = await w.run("enrich", file, "--fields", "Industry", "--preview");
  expect(pending.approval.action.rowNumbers).toEqual([2]);
  expect(api.prompts.length).toBe(0);
  await w.run("approve", pending.id, pending.approval.id);
  expect((await w.status(pending.id, "completed")).result.rows[0].values.Industry).toBe("Food");
  expect(api.prompts.length).toBe(1);
}, 15000);

test("multiple tool actions in one model reply never run together or become a final answer", async () => {
  await using w = await workspace();
  const path = w.file("Companies.csv", companies);
  let step = 0;
  using api = endpoint(() => {
    switch (++step) {
      case 1:
        return [enrich, query].map((v) => JSON.stringify(v)).join("\n");
      case 2:
        return JSON.stringify(query);
      case 3:
        return JSON.stringify({ ...enrich, selectionId: "last" });
      default:
        return JSON.stringify([query, enrich]);
    }
  });
  await w.run("providers", "set", "local", "--url", api.url, "--model", "demo", "--default");
  const job = await w.run("ask", "Classify German companies", "--file", path);
  expect(job.status).toBe("waiting");
  expect(job.approval.action.rowNumbers).toEqual([2, 4]);
  expect(api.prompts[1]).toContain("one action");
  expect(api.prompts[1]).not.toContain("Previous action:");
  expect(api.prompts).toHaveLength(3);
  const other = await w.run("--detach", "ask", "Classify again", "--file", path);
  expect((await w.status(other.id, "failed")).result.error).toContain("multiple actions");
  expect(api.prompts).toHaveLength(5);
  expect(readFileSync(path, "utf8")).toBe(companies);
}, 15000);

// Run only against a deliberately supplied local model server. A disposable
// profile contains no external MCP servers, commands, keys or user files.
const localToolUrl = process.env.ROWBIN_LOCAL_TOOL_URL;
const localToolModel = process.env.ROWBIN_LOCAL_TOOL_MODEL;
test.skipIf(!localToolUrl || !localToolModel)(
  "opt-in local model selects, enriches and counts proposed cells",
  async () => {
    if (!localToolUrl || !localToolModel) throw new Error("Set both local model variables");
    expect(["localhost", "127.0.0.1", "[::1]"]).toContain(new URL(localToolUrl).hostname);
    await using w = await workspace();
    await w.run(
      "providers",
      "set",
      "offline",
      "--url",
      localToolUrl,
      "--model",
      localToolModel,
      "--default",
    );
    const original = "Company,Country,Product\nAlder,DE,Bread\nOrbit,GB,Meters\nLinden,DE,Flour\n";
    const file = w.file("Suppliers.csv", original);
    const ask = await w.run(
      "ask",
      "Only for rows where Country is DE, enrich this table with one new column named Industry. Classify each product as Food or Electronics. Then count the German companies per proposed Industry using SQL and report the totals.",
      "--file",
      file,
    );
    expect(ask.status).toBe("waiting");
    expect(ask.approval.action).toMatchObject({
      kind: "Enrichment",
      provider: "offline",
      path: file,
      fields: ["Industry"],
      rows: 2,
      rowNumbers: [2, 4],
    });
    expect(ask.approval.action.selectionId).toBeString();
    await w.run("approve", ask.id, ask.approval.id);
    const done = await w.run("watch", ask.id);
    expect(done.status).toBe("completed");
    const flow = done.result.enrichments[0];
    expect(flow.rows.map((r: { row: number }) => r.row)).toEqual([2, 4]);
    expect(flow.rows.map((r: { values: { Industry: string } }) => r.values.Industry)).toEqual([
      "Food",
      "Food",
    ]);
    expect(JSON.stringify(flow.rows)).not.toContain("://");
    const counts = done.result.evidence.find(
      (e: { proposalId?: string }) => e.proposalId === flow.proposalId,
    );
    expect(counts.rows).toContainEqual(["Food", 2]);
    expect(readFileSync(file, "utf8")).toBe(original);
  },
  240000,
);
