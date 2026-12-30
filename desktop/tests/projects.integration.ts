import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, endpoint, until, workspace } from "./service";

const schema = [
  { id: "vendor", label: "Vendor", type: "text" },
  { id: "amount", label: "Amount", type: "currency" },
  { id: "date", label: "Date", type: "date" },
  { id: "extra", label: "Unsupported", type: "number" },
];
const response = JSON.stringify({
  values: {
    vendor: { value: "Apex", quote: "Vendor Apex", ref: 1 },
    amount: { value: 2400, quote: "$2,400.00", ref: 2 },
    date: { value: "2025-02-29", quote: "February", ref: 3 },
    extra: { value: 24, quote: "$2,400.00", ref: 2 },
  },
});
const invoice = "Vendor Apex\nTotal $2,400.00\n";
type Row = { id: string; name: string; revision: string; status: string; updated: number };
type Run = Awaited<ReturnType<typeof workspace>>;

function documents(w: Run, count: number) {
  const dir = join(w.home, "Bills");
  mkdirSync(dir);
  for (let i = 0; i < count; i++) {
    writeFileSync(
      join(dir, `receipt-${i}.${i % 2 === 0 ? "txt" : "md"}`),
      `${invoice}Internal reference REF-${i}.\n`,
    );
  }
  return dir;
}
const configure = (w: Run, url: string) =>
  w.run("providers", "set", "local", "--url", url, "--model", "demo", "--default");
const project = (w: Run, dir: string) =>
  w.run("project", "create", "Bills", "--root", dir, "--wait");

test("CLI indexes 100 mixed documents offline, including scanned PDF pages, local versions and linked sheets", async () => {
  await using w = await workspace();
  const dir = documents(w, 96);
  const pdf = join(dir, "invoice.pdf");
  copyFileSync(join(import.meta.dir, "fixtures/reader.pdf"), pdf);
  writeFileSync(join(dir, "customers.tsv"), "Name\tCode\nPine\tP032\n");
  for (const ext of ["docx", "xlsx"]) {
    const file = join(dir, `terms.${ext}`);
    await w.run("new", file);
    const change =
      ext === "docx"
        ? { type: "appendText", value: "Invoice Meridian" }
        : { type: "setCell", cell: "C3", value: "Firefly" };
    const item = await w.run("propose", file, "--changes", JSON.stringify([change]));
    await w.run("apply", item.id);
  }
  await w.run("ocr-packs", "default", "eng,rus");
  const p = await project(w, dir);
  expect(p).toMatchObject({ files: 100, errors: 0, state: "ready" });
  const search = async (q: string) =>
    (await w.run("project", "search", q, "--project", p.id)).items;
  expect((await search("Москва"))[0]).toMatchObject({ part: 2, method: "ocr", kind: "pdf" });
  const hit = (await search("Meridian"))[0];
  expect(hit).toMatchObject({ kind: "docx", method: "text" });
  expect(
    (await w.run("project", "passage", p.id, hit.file, hit.revision, String(hit.part))).body,
  ).toContain("Meridian");
  expect((await search("Firefly"))[0]).toMatchObject({
    kind: "xlsx",
    part: 3,
    method: "cells",
    quote: "C3 = Firefly",
  });
  expect((await search("P032"))[0]).toMatchObject({ kind: "csv", part: 2 });
  expect((await search("Apex")).length).toBe(40);
  const prior = await w.run("project", "records", p.id);
  await w.run("project", "pause", p.id);
  const path = join(dir, "receipt-1.md");
  writeFileSync(path, "Amended receipt\n");
  const paused = await w.run("project", "show", p.id);
  expect(paused.state).toBe("paused");
  expect(await search("Amended")).toHaveLength(0);
  const resumed = await w.run("project", "resume", p.id, "--wait");
  expect(resumed.total).toBe(1);
  expect((await search("Amended"))[0].name).toBe("receipt-1.md");
  const after = await w.run("project", "records", p.id);
  expect(
    after.items.filter((r: Row, i: number) => r.updated !== prior.items[i].updated),
  ).toHaveLength(1);
  await w.run(
    "project",
    "configure",
    p.id,
    "--version",
    String(resumed.version),
    "--exclude",
    "customers.tsv",
  );
  expect(await search("P032")).toEqual([]);
  expect((await w.run("project", "show", p.id)).files).toBe(99);
  await w.restart();
  expect((await search("Москва"))[0].part).toBe(2);
  await w.run("project", "remove", p.id, "--confirm");
  expect(await w.run("project", "list")).toEqual([]);
  expect(readFileSync(path, "utf8")).toBe("Amended receipt\n");
  expect(readFileSync(pdf).byteLength).toBeGreaterThan(2000);
}, 60000);

test("preview, approve, extract, bulk review and reprocess exactly one changed record", async () => {
  await using w = await workspace();
  const dir = documents(w, 8);
  using api = endpoint((prompt) =>
    prompt.startsWith("Design a concise") ? JSON.stringify({ fields: schema }) : response,
  );
  await configure(w, api.url);
  const p = await project(w, dir);
  const start = await w.run(
    "project",
    "extract",
    p.id,
    "Get the vendor, amount, date and extra field",
  );
  expect(start.approval.action).toMatchObject({
    provider: "local",
    model: "demo",
    documents: 3,
    requests: 4,
    total: 8,
  });
  expect(api.prompts.length).toBe(0);
  await w.run("approve", start.id, start.approval.id);
  const { result } = await w.status(start.id, "completed");
  expect(result.preview.length).toBe(3);
  expect(result.fields).toEqual(schema);
  expect(api.prompts).toHaveLength(4);
  expect((await w.run("project", "show", p.id)).layout.fields).toHaveLength(0);
  const proposal = await w.run("project", "plan", p.id, result.plan);
  expect(proposal.preview[0].values).toMatchObject({
    vendor: { value: "Apex", state: "verified", evidence: { quote: "Vendor Apex", part: 1 } },
    amount: { value: 2400, state: "verified", evidence: { part: 2, method: "text" } },
    extra: { state: "unsupported" },
    date: { state: "unsupported" },
  });
  expect(api.prompts.slice(1).every((prompt) => prompt.match(/REF-\d+/g)?.length === 1)).toBeTrue();
  const pending = await w.run("project", "run", p.id, result.plan);
  expect(pending.approval.action).toMatchObject({ requests: 5, documents: 8, fields: schema });
  expect(api.prompts).toHaveLength(4);
  await w.run("approve", pending.id, pending.approval.id);
  expect((await w.status(pending.id, "completed")).result.processed).toBe(8);
  expect(api.prompts).toHaveLength(9);
  await expect(w.run("project", "run", p.id, result.plan)).rejects.toThrow("reviewed");
  const view = () => w.run("project", "records", p.id);
  const table = await view();
  expect(table.items[0].cells.amount.value).toBeNull();
  const entries = JSON.stringify(
    table.items.map((r: Row) => ({ file: r.id, revision: r.revision })),
  );
  const accept = await w.run(
    "project",
    "review",
    p.id,
    "accept",
    entries,
    "--epoch",
    String(table.epoch),
  );
  expect(accept).toMatchObject({ reviewed: 16, unverified: 16 });
  const ready = await view();
  expect(ready.items[0].cells.amount.value).toBe(2400);
  await w.run("project", "review", p.id, "reject", entries, "--epoch", String(ready.epoch));
  const row = ready.items[0];
  await w.run("project", "manual", p.id, row.id, "amount", row.revision, "72.15");
  expect((await w.run("project", "query", p.id, "SELECT sum(Amount) FROM data")).rows).toEqual([
    [16872.15],
  ]);
  const original = join(dir, row.name);
  const updated = join(dir, "changed.txt");
  renameSync(original, updated);
  writeFileSync(updated, `${invoice}Amended`);
  await w.run("project", "index", p.id, "--wait");
  const review = await w.run("project", "records", p.id, "--review");
  expect(review.total).toBe(1);
  expect(review.items[0]).toMatchObject({
    id: row.id,
    status: "stale",
    cells: { amount: { value: 72.15, state: "manual" }, vendor: { value: null, state: "stale" } },
  });
  const refresh = await w.run(
    "project",
    "extract",
    p.id,
    "--fields",
    JSON.stringify(schema),
    "--changed-only",
  );
  expect(refresh.approval.action).toMatchObject({ documents: 1, total: 1, requests: 1 });
  await w.run("approve", refresh.id, refresh.approval.id);
  const next = (await w.status(refresh.id, "completed")).result;
  const batch = await w.run("project", "run", p.id, next.plan, "--confirm");
  expect(batch.result.processed).toBe(1);
  expect(api.prompts).toHaveLength(10);
  const fresh = (await w.run("project", "records", p.id, "--file", row.id)).items[0];
  expect(fresh.cells.amount).toMatchObject({ value: 72.15, proposed: { value: 2400 } });
  expect(readFileSync(updated, "utf8")).toBe(`${invoice}Amended`);
}, 45000);

test("cancel and restart a project batch without repeating checkpointed documents", async () => {
  await using w = await workspace();
  let release = () => {};
  const deferred = new Promise<void>((r) => {
    release = r;
  });
  let count = 0;
  using api = endpoint(async () => {
    if (++count === 5) await deferred;
    return response;
  });
  await configure(w, api.url);
  const dir = documents(w, 10);
  const { id } = await project(w, dir);
  const start = await w.run("project", "extract", id, "--fields", JSON.stringify(schema));
  await w.run("approve", start.id, start.approval.id);
  const { result } = await w.status(start.id, "completed");
  const batch = await w.run("project", "run", id, result.plan, "--confirm", "--detach");
  try {
    await until(
      async () => count,
      (n) => n === 5,
    );
    await w.run("cancel", batch.id);
    await w.status(batch.id, "cancelled");
  } finally {
    release();
  }
  await w.restart();
  await w.run("project", "index", id, "--wait");
  const done = await w.run("resume", batch.id);
  expect(done.result).toMatchObject({ processed: 10, resumed: 4 });
  expect(count).toBe(11);
  expect((await w.run("project", "history", id, "--field", "vendor")).length).toBe(10);
}, 30000);

test("real stdio project MCP restricts search, tools, approvals and job access even with a shared parent root", async () => {
  await using w = await workspace();
  const root = documents(w, 3);
  const other = join(w.home, "Private");
  mkdirSync(other);
  writeFileSync(join(other, "another.md"), "Private client confidential");
  const p = await project(w, root);
  const second = await project(w, other);
  using api = endpoint(() => response);
  await configure(w, api.url);
  const server = (name: string, id: string, folder = w.home) => ({
    name,
    command: cli,
    args: ["mcp", "serve", "--root", folder, "--project", id],
    enabled: true,
  });
  await w.configure("servers", [
    server("bills", p.id),
    server("other", second.id),
    server("wrong", p.id, other),
  ]);
  const list = await w.run("mcp", "tools", "bills");
  for (const name of [
    "project_search",
    "project_records",
    "query",
    "extract",
    "enrich",
    "create_view",
    "update_page",
  ]) {
    expect(JSON.stringify(list)).toContain(`rowbin_${name}`);
  }
  expect(JSON.stringify(list)).not.toContain("rowbin_approve");
  await expect(w.run("mcp", "tools", "wrong")).rejects.toThrow();
  const call = async (name: string, args: object, status = "completed", server = "bills") => {
    const job = await w.run(
      "mcp",
      "call",
      server,
      `rowbin_${name}`,
      "--arguments",
      JSON.stringify(args),
    );
    await w.run("approve", job.id, job.approval.id);
    return (await w.status(job.id, status)).result;
  };
  expect((await call("project", {})).readyByKind).toEqual({ md: 1, txt: 2 });
  expect((await call("project_search", { query: "confidential" })).items).toHaveLength(0);
  await call("project_search", { query: "confidential", project: second.id }, "failed");
  const hit = (await call("project_search", { query: "Apex" })).items[0];
  expect(
    (await call("project_passage", { file: hit.file, revision: hit.revision, part: 1 })).body,
  ).toContain("Vendor Apex");
  const listOfRows = await call("project_records", {});
  expect(listOfRows.total).toBe(3);
  expect((await call("query", { sql: "SELECT count(*) FROM data" })).rows).toEqual([[3]]);
  const plan = await call("create_view", { view: { name: "Group by kind", group: "kind" } });
  expect((await w.run("project", "show", p.id)).layout.views).toHaveLength(0);
  await call("create_view", { view: { name: "Test" }, allow: true }, "failed");
  await call("create_view", { view: { name: "invalid", sort: ["document"] } }, "failed");
  await call("extract", { fields: schema, files: [] }, "failed");
  await call("enrich", { fields: schema, view: { invalid: true } }, "failed");
  await call("update_page", { blocks: [{ type: "summary", text: { invalid: true } }] }, "failed");
  await w.run("project", "decide", p.id, plan.plan, "accept");
  const page = await call("update_page", { blocks: [{ type: "summary", text: "Bills" }] });
  await w.run("project", "decide", p.id, page.plan, "reject");
  const preview = await call("extract", { fields: schema, files: [hit.file] });
  const pending = await w.status(preview.id, "waiting");
  const approval = pending.events.at(-1);
  expect(approval.action).toMatchObject({ provider: "local", documents: 1 });
  expect(api.prompts).toHaveLength(0);
  await call("job", { id: preview.id }, "failed", "other");
  await call("cancel", { id: preview.id }, "failed", "other");
  expect((await call("job", { id: preview.id })).status).toBe("waiting");
  await w.run("approve", preview.id, approval.id);
  const result = await w.status(preview.id, "completed");
  expect(result.result.preview).toHaveLength(1);
  expect(api.prompts[0]).not.toContain("confidential");
  expect((await w.run("project", "show", p.id)).layout.fields).toHaveLength(0);
  expect((await w.run("project", "show", p.id)).layout.views[0].name).toBe("Group by kind");
}, 60000);

test("project chat selects scoped tools, returns citations and proposes a summary without applying it", async () => {
  await using w = await workspace();
  const dir = documents(w, 3);
  const p = await project(w, dir);
  let index = 0;
  const source = (await w.run("project", "search", "Apex", "--project", p.id)).items[0];
  const outputs = [
    { action: "rowbin_project_search", query: "Apex", limit: 1 },
    {
      action: "rowbin_project_passage",
      file: source.file,
      revision: source.revision,
      part: source.part,
    },
    { action: "rowbin_query", sql: "SELECT count(*) AS n FROM data" },
    { answer: "Three bills from Apex." },
    { action: "rowbin_update_page", blocks: [{ type: "summary", text: "Three supplier bills" }] },
    { action: "rowbin_enrich", fields: schema, prompt: "Read invoice amounts" },
  ];
  using api = endpoint(() =>
    index < outputs.length ? JSON.stringify(outputs[index++]) : response,
  );
  await configure(w, api.url);
  const ask = (prompt: string) => w.run("project", "ask", p.id, prompt, "--thread", "bills");
  const { result } = await ask("Count all my bills and find an example supplier");
  expect(result.citations).toHaveLength(1);
  expect(result.citations[0]).toMatchObject({ part: 1, quote: "Vendor Apex" });
  expect(api.prompts[0]).toContain('{"md":1,"txt":2}');
  expect(api.prompts[0]).not.toContain("REF-");
  expect(api.prompts[1]).toContain("Vendor Apex");
  expect(api.prompts[1]).not.toContain(w.home);
  expect(api.prompts[2]).toContain("Vendor Apex");
  expect(api.prompts[3]).toContain("[[3]]");
  expect(result.answer).toContain("Three");
  const summary = await ask("Summarize these on the project page");
  expect(api.prompts[4]).toContain("Three bills");
  expect(summary.result.kind).toBe("page");
  expect((await w.run("project", "show", p.id)).layout.blocks).toHaveLength(2);
  await w.run("project", "decide", p.id, summary.result.plan, "accept");
  expect((await w.run("project", "show", p.id)).layout.blocks.at(-1).text).toBe(
    "Three supplier bills",
  );
  const pending = await ask("Enrich the register with invoice fields");
  expect(pending.approval.action).toMatchObject({ enrich: true, fields: schema });
  expect(api.prompts.length).toBe(6);
  await w.run("approve", pending.id, pending.approval.id);
  const preview = (await w.status(pending.id, "completed")).result;
  expect(preview.preview.length).toBe(3);
  expect(api.prompts.length).toBe(9);
}, 20000);

test("the active workspace sees folder changes without a manual rescan or provider call", async () => {
  await using w = await workspace();
  using api = endpoint(() => response);
  await configure(w, api.url);
  const dir = documents(w, 1);
  const { id } = await project(w, dir);
  const first = join(dir, "receipt-0.txt");
  const second = join(dir, "inbox.txt");
  writeFileSync(first, "Updated receipt");
  writeFileSync(second, "Second receipt");
  const search = () => w.run("project", "search", "receipt", "--project", id);
  const rows = await until(
    async () => {
      const matches = await search();
      return matches.items.filter((hit: { part: number }) => hit.part > 0);
    },
    (matches) => matches.length === 2,
    22000,
  );
  expect(rows.map((h: { quote: string }) => h.quote).sort()).toEqual([
    "Second receipt",
    "Updated receipt",
  ]);
  expect(api.prompts).toHaveLength(0);
  await w.run("project", "pause", id);
  writeFileSync(first, "Replacement");
  const stale = (await search()).items;
  expect(stale.every((hit: { name: string }) => hit.name === "inbox.txt")).toBeTrue();
  await w.run("project", "resume", id, "--wait");
  expect((await w.run("project", "search", "Replacement", "--project", id)).items).toHaveLength(1);
}, 32000);

test("batch pins the approved file revisions, skips a changed sample and cannot be claimed twice", async () => {
  await using w = await workspace();
  using api = endpoint(() => response);
  await configure(w, api.url);
  const dir = documents(w, 5);
  const { id } = await project(w, dir);
  const preview = await w.run(
    "project",
    "extract",
    id,
    "--fields",
    JSON.stringify(schema.slice(0, 2)),
  );
  await w.run("approve", preview.id, preview.approval.id);
  const { result } = await w.status(preview.id, "completed");
  expect(result.planPending).toBeTrue();
  const first = await w.run("project", "run", id, result.plan);
  const duplicate = await w.run("project", "run", id, result.plan);
  const sample = result.preview[1];
  writeFileSync(join(dir, sample.name), "Secret changed revision");
  const files = (await w.run("project", "plan", id, result.plan)).files;
  const later = files[3];
  writeFileSync(join(dir, later.name), "Private updated after preview");
  await w.run("approve", first.id, first.approval.id);
  const batch = await w.status(first.id, "completed");
  expect(batch.request.documents).toBe(5);
  expect(batch.request.files).toBeUndefined();
  expect(batch.result.processed).toBe(3);
  expect(batch.result.skipped.map((f: { file: string }) => f.file)).toEqual([
    sample.file,
    later.id,
  ]);
  expect((await w.run("job", preview.id)).result.planPending).toBeFalse();
  await w.run("approve", duplicate.id, duplicate.approval.id);
  expect((await w.status(duplicate.id, "failed")).result.error).toContain("already handled");
  expect(api.prompts).toHaveLength(4);
  expect(api.prompts.join(" ")).not.toContain("Private updated");
  expect(await w.run("project", "history", id, "--field", "vendor")).toHaveLength(3);
  await w.run("project", "index", id, "--wait");
  const rows = await w.run("project", "records", id);
  expect(rows.items.find((r: Row) => r.id === sample.file).cells).toEqual({});
  expect(rows.items.find((r: Row) => r.id === later.id).cells).toEqual({});
}, 30000);

test("a stopped chat extraction restores its selected record and requests permission again", async () => {
  await using w = await workspace();
  const dir = documents(w, 5);
  const { id } = await project(w, dir);
  const row = (await w.run("project", "records", id)).items[2];
  const actions = [
    { action: "rowbin_project_passage", file: row.id, revision: row.revision, part: 2 },
    { action: "rowbin_extract", files: [row.id], fields: schema.slice(0, 2) },
  ];
  using api = endpoint(() => (actions.length ? JSON.stringify(actions.shift()) : response));
  await configure(w, api.url);
  const first = await w.run(
    "project",
    "ask",
    id,
    "Read just the selected invoice, then extract it.",
  );
  expect(api.prompts[1]).toContain("Total $2,400.00");
  expect(api.prompts[1]).not.toContain(w.home);
  expect(first.approval.action.files).toEqual([row.name]);
  await w.run("cancel", first.id);
  await w.status(first.id, "cancelled");
  const resumed = await w.run("resume", first.id);
  expect(resumed.approval.id).not.toBe(first.approval.id);
  expect(resumed.approval.action.files).toEqual([row.name]);
  await expect(w.run("approve", first.id, first.approval.id)).rejects.toThrow("expired");
  expect(api.prompts).toHaveLength(2);
  await w.run("approve", first.id, resumed.approval.id);
  const { result } = await w.status(first.id, "completed");
  expect(result.preview).toHaveLength(1);
  expect(result.preview[0].file).toBe(row.id);
  expect(api.prompts).toHaveLength(3);
}, 25000);

test("a provider or folder change cannot inherit the last project's private prompt context", async () => {
  await using w = await workspace();
  const dir = documents(w, 2);
  const { id } = await project(w, dir);
  using one = endpoint(() => JSON.stringify({ answer: "Private answer one" }));
  using two = endpoint(() => JSON.stringify({ answer: "Private answer two" }));
  await configure(w, one.url);
  const ask = (prompt: string) => w.run("project", "ask", id, prompt, "--thread", "shared");
  await ask("First private prompt");
  await ask("Continue");
  expect(one.prompts[1]).toContain("Private answer one");
  await configure(w, two.url);
  await ask("Same project, new provider");
  expect(two.prompts[0]).not.toContain("First private prompt");
  expect(two.prompts[0]).not.toContain("Private answer one");
  const preview = await w.run("project", "extract", id, "--fields", JSON.stringify(schema));
  const state = await w.run("project", "show", id);
  await w.run(
    "project",
    "configure",
    id,
    "--version",
    String(state.version),
    "--exclude",
    "receipt-0.txt",
  );
  await w.run("approve", preview.id, preview.approval.id);
  const failure = await w.status(preview.id, "failed");
  expect(failure.result.error).toContain("exclusions");
  expect(two.prompts).toHaveLength(1);
  await ask("After excluding a file");
  expect(two.prompts[1]).not.toContain("Private answer two");
  expect(two.prompts[1]).not.toContain("Same project, new provider");
  expect((await w.run("project", "records", id)).total).toBe(1);
}, 30000);

test("chat uses the complete SQL selection for project enrichment and cannot expand it", async () => {
  await using w = await workspace();
  const { id } = await project(w, documents(w, 28));
  const query = "SELECT _id FROM data WHERE kind='md'";
  const row = (await w.run("project", "records", id, "--kind", "txt")).items[0];
  const select = (sql: string) => ({ action: "rowbin_query", sql, selectFiles: true });
  const enrich = { action: "rowbin_enrich", fields: schema.slice(0, 2) };
  const actions: object[] = [
    select("SELECT _id FROM data WHERE kind='absent'"),
    enrich,
    select("SELECT missing FROM data"),
    enrich,
    select(query),
    { ...enrich, files: [row.id] },
    select(query),
    enrich,
  ];
  using api = endpoint(() => (actions.length ? JSON.stringify(actions.shift()) : response));
  await configure(w, api.url);
  const ask = () => w.run("project", "ask", id, "Select and enrich only the Markdown documents.");
  await expect(ask()).rejects.toThrow("No matching documents");
  await expect(ask()).rejects.toThrow("Cannot start extraction from this selection");
  await expect(ask()).rejects.toThrow("outside the selected rows");
  const preview = await ask();
  expect(api.prompts).toHaveLength(8);
  expect(preview.approval.action).toMatchObject({ selectionSql: query, total: 14, documents: 3 });
  expect(preview.approval.action.files.every((s: string) => s.endsWith(".md"))).toBeTrue();
  await w.run("approve", preview.id, preview.approval.id);
  const done = await w.status(preview.id, "completed");
  const plan = await w.run("project", "plan", id, done.result.plan);
  expect(plan.files).toHaveLength(14);
  expect(plan.files.every((r: Row) => r.name.endsWith(".md"))).toBeTrue();
  expect(plan.selectionSql).toBe(query);
  expect(api.prompts).toHaveLength(11);
}, 25000);

test("SQL returning file IDs binds later previews even when the agent omits selectFiles", async () => {
  await using w = await workspace();
  const { id } = await project(w, documents(w, 28));
  const select = (columns: string, kind: string) => ({
    action: "rowbin_query",
    sql: `SELECT ${columns} FROM data WHERE kind='${kind}'`,
  });
  const fields = { action: "rowbin_extract", fields: schema.slice(0, 1) };
  const only = select("_id", "md");
  const names = select("_id,kind,document", "md");
  const steps = [
    select("_id", "invalid"),
    fields,
    select("_id,document", "invalid"),
    fields,
    only,
    fields,
    names,
    fields,
    select("_id", "invalid"),
    names,
    fields,
  ];
  using api = endpoint(() => JSON.stringify(steps.shift()));
  await configure(w, api.url);
  const ask = () =>
    w.run("project", "ask", id, "Use SQL to extract suppliers from the Markdown files");
  await expect(ask()).rejects.toThrow("No matching documents");
  await expect(ask()).rejects.toThrow("No matching documents");
  for (const query of [only, names, names]) {
    const job = await ask();
    expect(job.approval.action).toMatchObject({ selectionSql: query.sql, total: 14, documents: 3 });
    expect(job.approval.action.files.every((s: string) => s.endsWith(".md"))).toBeTrue();
    await w.run("cancel", job.id);
  }
  expect(api.prompts[7]).toContain('"selectedFiles":14');
  expect(api.prompts[7]).toContain('"columns":["kind","document"]');
  expect(api.prompts[7]).toContain('"truncated":true');
  expect(steps).toHaveLength(0);
}, 25000);

const localUrl = process.env.ROWBIN_LOCAL_TOOL_URL;
const localModel = process.env.ROWBIN_LOCAL_TOOL_MODEL;
test.skipIf(!localUrl || !localModel)(
  "opt-in live project extraction verifies source support and totals",
  async () => {
    if (!localUrl || !localModel) throw Error("Set both local model variables");
    expect(["localhost", "127.0.0.1", "[::1]"]).toContain(new URL(localUrl).hostname);
    await using w = await workspace();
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
    const dir = join(w.home, "Receipts");
    mkdirSync(dir);
    writeFileSync(join(dir, "First.txt"), "Supplier: Cedar\nTotal: $450\n");
    writeFileSync(join(dir, "Second.md"), "Supplier: Lotus\nTotal: $320\n");
    const { id } = await project(w, dir);
    const preview = await w.run(
      "project",
      "extract",
      id,
      "Extract exactly the company name and amount.",
      "--fields",
      JSON.stringify([
        { id: "supplier", type: "text", label: "Supplier" },
        { id: "amount", type: "currency", label: "Total" },
      ]),
    );
    await w.run("approve", preview.id, preview.approval.id);
    const status = await until(
      () => w.run("job", preview.id),
      (j) => !["running", "waiting"].includes(j.status),
      420000,
    );
    expect(status.status).toBe("completed");
    const plan = status.result;
    expect(plan.preview[0].values.supplier).toMatchObject({
      value: "Cedar",
      state: "verified",
      evidence: { part: 1 },
    });
    expect(plan.preview[1].values.amount).toMatchObject({
      value: 320,
      state: "verified",
      evidence: { part: 2 },
    });
    const batch = await w.run("project", "run", id, plan.plan, "--confirm");
    expect(batch.result.processed).toBe(2);
    const rows = await w.run("project", "records", id);
    const review = await w.run(
      "project",
      "review",
      id,
      "accept",
      JSON.stringify(rows.items.map((r: Row) => ({ file: r.id, revision: r.revision }))),
      "--epoch",
      String(rows.epoch),
    );
    expect(review.reviewed).toBe(4);
    expect((await w.run("project", "query", id, "SELECT sum(Total) FROM data")).rows).toEqual([
      [770],
    ]);
  },
  480000,
);

test.skipIf(!localUrl || !localModel)(
  "opt-in live project chat cites a text source and selects Markdown documents with SQL",
  async () => {
    if (!localUrl || !localModel) throw Error("Set both local model variables");
    expect(["localhost", "127.0.0.1", "[::1]"]).toContain(new URL(localUrl).hostname);
    await using w = await workspace();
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
    const dir = join(w.home, "Invoices");
    mkdirSync(dir);
    for (const name of ["Cedar.txt", "Harbor.md", "Linden.txt", "Willow.md", "Teams.csv"]) {
      copyFileSync(join(import.meta.dir, "../examples/Invoices", name), join(dir, name));
    }
    const { id } = await w.run("project", "create", "Invoices", "--root", dir, "--wait");
    const ask = (prompt: string) => w.run("project", "ask", id, prompt);
    const search = await ask("Find the invoice for printer paper and cite its location.");
    expect(search.result.citations).toContainEqual(
      expect.objectContaining({
        name: "Cedar.txt",
        part: 7,
        quote: expect.stringContaining("Printer paper"),
      }),
    );
    const preview = await ask(
      "Use SQL to select only Markdown invoices, then extract the due date from those files.",
    );
    expect(preview.approval.action.selectionSql).toMatch(/\b_id\b/i);
    expect(preview.approval.action.files.sort()).toEqual(["Harbor.md", "Willow.md"]);
    await w.run("approve", preview.id, preview.approval.id);
    const status = await until(
      () => w.run("job", preview.id),
      (j) => !["running", "waiting"].includes(j.status),
      420000,
    );
    expect(status.status).toBe("completed");
    expect(status.result.preview).toHaveLength(2);
    for (const record of status.result.preview) {
      expect(Object.values(record.values)).toContainEqual(
        expect.objectContaining({
          value: record.name === "Harbor.md" ? "2026-06-12" : "2026-06-26",
          state: "verified",
          evidence: expect.objectContaining({ part: 5 }),
        }),
      );
    }
    expect((await w.run("project", "show", id)).layout.fields).toHaveLength(0);
  },
  480000,
);

test("project chat links exact SQL records, skips ambiguous names and checks a new summary against project data", async () => {
  await using w = await workspace();
  const dir = documents(w, 1);
  for (const parent of ["May", "June"]) {
    mkdirSync(join(dir, parent));
    writeFileSync(join(dir, parent, "receipt.txt"), invoice);
  }
  const { id } = await project(w, dir);
  const query = (columns: string) => ({
    action: "rowbin_query",
    sql: `SELECT ${columns} FROM data ORDER BY document`,
  });
  const summary = (text: string) => ({
    action: "rowbin_update_page",
    blocks: [{ type: "summary", text }],
  });
  const items: object[] = [
    query("document, kind"),
    { answer: "Three records." },
    query("_id, document"),
    { answer: "Exact records." },
    summary("Placeholder"),
    query("count(*)"),
    summary("Three source records."),
    { action: "rowbin_create_view", view: { name: "By source", group: "invalid" } },
    { action: "rowbin_create_view", view: { name: "By source", group: "kind" } },
  ];
  using model = endpoint(() => JSON.stringify(items.shift()) + (items.length === 0 ? "}" : ""));
  await configure(w, model.url);
  const ask = async (s: string) => (await w.run("project", "ask", id, s)).result;
  const names = await ask("Show filenames.");
  expect(names.citations).toHaveLength(1);
  expect(names.citations[0]).toMatchObject({
    part: 0,
    name: "receipt-0.txt",
    location: "Register",
    method: "record",
  });
  const exact = await ask("Show each source ID and filename.");
  expect(new Set(exact.citations.map((v: { file: string }) => v.file)).size).toBe(3);
  const page = await ask("Summarize the number of source documents on my overview.");
  expect(model.prompts[5]).toContain("Read the project data");
  expect(page.citations).toHaveLength(0);
  const plan = await w.run("project", "plan", id, page.plan);
  expect(plan.change[0].text).toBe("Three source records.");
  const view = await ask("Group by file format.");
  expect(model.prompts[8]).toContain("Unknown view column invalid");
  expect(view.kind).toBe("view");
  const state = await w.run("project", "show", id);
  expect(state.pending).toHaveLength(2);
  expect(state.layout.views).toHaveLength(0);
  expect(state.layout.blocks).toHaveLength(2);
}, 30000);

test("project agent checks currency amounts before proposing a summary and retries malformed tool replies", async () => {
  await using w = await workspace();
  const p = await project(w, documents(w, 2));
  const { id } = p;
  await w.run(
    "project",
    "layout",
    id,
    JSON.stringify({ fields: [schema[1]] }),
    "--version",
    String(p.version),
  );
  const records = await w.run("project", "records", id);
  for (const [i, item] of records.items.entries()) {
    await w.run(
      "project",
      "manual",
      id,
      item.id,
      "amount",
      item.revision,
      i === 0 ? "750" : "1050",
    );
  }
  const summary = (text: string) => ({
    action: "rowbin_update_page",
    blocks: [{ type: "summary", text }],
  });
  const query = (sql: string) => ({ action: "rowbin_query", sql });
  const actions = [
    query("SELECT document, Amount FROM data"),
    summary("Total spending is $1,795."),
    query("SELECT SUM(Amount) AS Spend FROM data"),
    summary("Total spending is $1,800.00."),
  ];
  const reply = JSON.stringify(summary("Unrequested change"));
  const messages = [`${reply}\n${reply}`, ...actions.map((item) => JSON.stringify(item))];
  using api = endpoint(() => messages.shift() ?? "{}");
  await configure(w, api.url);
  const job = await w.run("project", "ask", id, "Propose an overview summary of spending.");
  expect(api.prompts).toHaveLength(5);
  expect(api.prompts[1]).toContain("ONE valid JSON object");
  expect(api.prompts[3]).toContain("amount in the summary is missing");
  expect(api.prompts[3]).not.toContain("$1,795");
  expect(api.prompts[4]).not.toContain("$1,795");
  expect(job.result.kind).toBe("page");
  const preview = await w.run("project", "plan", id, job.result.plan);
  expect(preview.change[0].text).toBe("Total spending is $1,800.00.");
  expect((await w.run("project", "show", id)).pending).toHaveLength(1);
}, 30000);

test("chat explains SQL column mistakes without treating a failed read as a file selection", async () => {
  await using w = await workspace();
  const p = await project(w, documents(w, 2));
  const field = { id: "amount", label: "Invoice Total", type: "currency" };
  await w.run(
    "project",
    "layout",
    p.id,
    JSON.stringify({ fields: [field] }),
    "--version",
    String(p.version),
  );
  const row = (await w.run("project", "records", p.id)).items[0];
  await w.run("project", "manual", p.id, row.id, field.id, row.revision, "375");
  const query = (sql: string) => ({ action: "rowbin_query", sql });
  const wrong = query("SELECT document, amount FROM data");
  const corrected = query('SELECT document, "Invoice Total" FROM data WHERE "Invoice Total" > 300');
  const actions = [
    wrong,
    corrected,
    { answer: "One invoice over 300." },
    wrong,
    corrected,
    { action: "rowbin_extract", fields: [field] },
  ];
  using api = endpoint(() => JSON.stringify(actions.shift()));
  await configure(w, api.url);
  const ask = (s: string) => w.run("project", "ask", p.id, s);
  const job = await ask("Which invoices total more than 300?");
  expect(job.result.citations).toMatchObject([{ file: row.id, location: "Register" }]);
  const failedRead = api.prompts[1].split("Tool result: ").at(-1) ?? "";
  expect(failedRead).toContain("no such column: amount");
  expect(failedRead).toContain('\\"Invoice Total\\"');
  expect(failedRead).not.toContain("selectedFiles");
  expect(api.prompts[2]).toContain("Register sources linked");
  await expect(ask("Extract fields on invoices over 300.")).rejects.toThrow(
    "Cannot start extraction from this selection",
  );
  expect(actions).toHaveLength(0);
}, 30000);
