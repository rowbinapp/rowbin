import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rpc } from "./bridge";
import { cli, endpoint, workspace } from "./service";

type Sandbox = Awaited<ReturnType<typeof workspace>>;
async function contracts(w: Sandbox) {
  const root = join(w.home, "contracts");
  mkdirSync(root);
  const write = (name: string, text = "Vendor Apex\nBudget $2,400.00\n") =>
    writeFileSync(join(root, name), text);
  write("One.txt");
  const { id, version } = await w.run("project", "create", "Contracts", "--root", root, "--wait");
  const fields = [
    { id: "vendor", type: "text", label: "Vendor" },
    { id: "budget", type: "currency", currencyCode: "USD", label: "Budget" },
  ];
  await w.run("project", "layout", id, JSON.stringify({ fields }), "--version", String(version));
  const cmd = (op: string, ...args: string[]) => w.run("project", "workflow", op, id, ...args);
  const save = (extra = {}) =>
    cmd(
      "save",
      JSON.stringify({
        name: "Check contracts",
        fields: ["vendor", "budget"],
        prompt: "Extract the vendor and agreed budget",
        ...extra,
      }),
    );
  const index = () => w.run("project", "index", id, "--wait");
  const records = () => w.run("project", "records", id);
  const apply = (run: string, version = 1) =>
    cmd("apply", run, "--version", String(version), "--confirm");
  return { id, root, write, cmd, save, index, records, apply };
}
const response = JSON.stringify({
  values: {
    vendor: { value: "Apex", quote: "Vendor Apex", ref: 1 },
    budget: { value: 2400, quote: "$2,400.00", ref: 2 },
  },
});

test("workflow CLI uses the approved provider only for missing fields and leaves the register alone until apply", async () => {
  await using w = await workspace();
  using api = endpoint(() => response);
  await w.run("providers", "set", "local", "--url", api.url, "--model", "demo", "--default");
  const c = await contracts(w);
  const wf = await c.save();
  expect((await c.cmd("list"))[0].id).toBe(wf.id);
  expect(wf.definition.shared).toBeFalse();
  const { preview, requests } = await c.cmd("preview", wf.id);
  expect(requests).toBe(1);
  const start = await c.cmd("run", wf.id, "--preview", preview, "--provider", "local");
  expect(start.approval.action).toMatchObject({ requests: 1, documents: 1, kind: "Run workflow" });
  expect(api.prompts).toHaveLength(0);
  await w.run("approve", start.id, start.approval.id);
  const { result } = await w.status(start.id, "completed");
  expect(api.prompts).toHaveLength(1);
  expect(api.prompts[0]).toContain("agreed budget");
  expect((await c.records()).items[0].cells).toEqual({});
  await expect(c.cmd("run", wf.id, "--preview", preview)).rejects.toThrow("pending");
  await expect(w.run("project", "decide", c.id, result.run, "accept")).rejects.toThrow();
  const review = await c.cmd("review", result.run);
  expect(review.projected.budget.USD).toBe(2400);
  expect(review.rows[0].cells[1].candidate.evidence.quote).toBe("$2,400.00");
  await expect(c.cmd("apply", result.run, "--version", "1")).rejects.toThrow("Confirm");
  await c.apply(result.run);
  expect((await c.records()).items[0].cells.budget.accepted.value).toBe(2400);
  const next = await c.cmd("preview", wf.id);
  expect(next).toMatchObject({ total: 0, requests: 0, counts: { unchanged: 1 } });
  const noop = await c.cmd("run", wf.id, "--preview", next.preview, "--provider", "local");
  expect(noop.result.status).toBe("unchanged");
  expect(api.prompts).toHaveLength(1);
  expect((await c.cmd("show", wf.id)).history.map((h: { status: string }) => h.status)).toContain(
    "applied",
  );
  await c.cmd("delete", wf.id, "--version", "1", "--confirm");
  expect(await c.cmd("list")).toEqual([]);
  expect((await c.records()).items[0].cells.vendor.value).toBe("Apex");
});

test("MCP workflows require opt-in and real evidence. Local review checks ownership, revocation and duplicate submissions", async () => {
  await using w = await workspace();
  const c = await contracts(w);
  const privateWorkflow = await c.save({ prompt: "Private notes" });
  const wf = await c.save({ name: "Shareable", shared: true });
  const project = c.id;
  const grant = (propose = "allow") =>
    rpc(w.home, {
      op: "shareSave",
      client: "custom",
      root: c.root,
      projects: [project],
      policy: {
        read: "deny",
        projectRead: "allow",
        projectWrite: "deny",
        inference: "deny",
        propose,
      },
    });
  const g = await grant();
  const call = (tool: string, params = {}, id = g.id) =>
    rpc(w.home, {
      op: "shareCall",
      id,
      tool: `rowbin_project_${tool}`,
      arguments: { project, ...params },
    });
  const list = await call("workflows");
  expect(list).toEqual([{ id: wf.id, name: "Shareable", version: 1 }]);
  await expect(call("workflow_preview", { workflow: privateWorkflow.id })).rejects.toThrow();
  const workflow = wf.id;
  const preview = await call("workflow_preview", { workflow });
  expect(JSON.stringify(preview)).not.toContain(w.home);
  const file = preview.files[0];
  const vendor = {
    file: file.id,
    revision: file.revision,
    field: "vendor",
    value: "Apex",
    part: 1,
    quote: "Vendor Apex",
  };
  const budget = {
    file: file.id,
    revision: file.revision,
    field: "budget",
    value: 2400,
    part: 2,
    quote: "$2,400.00",
  };
  const payload = { workflow, preview: preview.preview, entries: [vendor] };
  await expect(call("workflow_propose", payload, (await grant("deny")).id)).rejects.toThrow();
  for (const changes of [
    { field: "id" },
    { value: "Aperture" },
    { quote: "False quote" },
    { revision: "old" },
    { part: 2 },
  ]) {
    await expect(
      call("workflow_propose", { ...payload, entries: [{ ...vendor, ...changes }] }),
    ).rejects.toThrow();
  }
  expect((await c.cmd("show", wf.id)).pending).toBeNull();
  const proposal = await call("workflow_propose", payload);
  expect(proposal.appLink).toStartWith("rowbin://review/");
  expect(await rpc(w.home, { op: "resolveLink", url: proposal.appLink })).toMatchObject({
    kind: "review",
    id: proposal.run,
    project,
  });
  await expect(call("workflow_propose", payload)).rejects.toThrow();
  const append = { ...payload, entries: [budget], run: proposal.run, version: 1 };
  await expect(call("workflow_propose", append, (await grant()).id)).rejects.toThrow();
  const added = await call("workflow_propose", append);
  expect(added.version).toBe(2);
  await expect(
    call("workflow_apply", { run: added.run, version: 2, confirm: true }),
  ).rejects.toThrow();
  expect((await c.cmd("review", added.run)).projected.budget.USD).toBe(2400);
  expect((await c.records()).items[0].cells).toEqual({});
  await rpc(w.home, { op: "shareRemove", id: g.id });
  await expect(c.apply(added.run, 2)).rejects.toThrow();
  await expect(rpc(w.home, { op: "resolveLink", url: proposal.appLink })).rejects.toThrow();
  const other = await grant();
  const second = await call(
    "workflow_propose",
    { ...payload, entries: [vendor, budget] },
    other.id,
  );
  await c.apply(second.run);
  expect((await c.records()).items[0].cells.vendor.accepted).toMatchObject({
    value: "Apex",
    client: "custom",
    evidence: { quote: "Vendor Apex" },
  });
});

test("skipped inputs survive restart. Changed sources and older decisions never partially apply", async () => {
  await using w = await workspace();
  const c = await contracts(w);
  c.write("Two.txt");
  await c.index();
  const wf = await c.save();
  const preview = await c.cmd("preview", wf.id);
  const batch = await c.cmd("run", wf.id, "--preview", preview.preview);
  const [first, second] = preview.files;
  const changes = JSON.stringify([
    { file: first.id, values: { vendor: "Apex", budget: 2400 } },
    { file: second.id, skip: true },
  ]);
  const ready = await c.cmd("review", batch.run, "--version", "1", "--changes", changes);
  expect(ready).toMatchObject({ unresolved: 0, skipped: 1 });
  c.write(second.name, "Changed");
  await expect(c.apply(batch.run, ready.version)).rejects.toThrow();
  expect((await c.records()).items[0].cells).toEqual({});
  await c.cmd("review", batch.run, "--version", String(ready.version), "--discard");
  await c.index();
  const updated = await c.cmd("preview", wf.id);
  const next = await c.cmd("run", wf.id, "--preview", updated.preview);
  await c.cmd("review", next.run, "--version", "1", "--changes", changes);
  await w.restart();
  await c.index();
  await c.apply(next.run, 2);
  expect((await c.cmd("preview", wf.id)).counts).toMatchObject({ unchanged: 1, skipped: 1 });
  const retry = await c.cmd("preview", wf.id, "--retry-skipped");
  expect(retry.files[0].id).toBe(second.id);
  expect(retry.counts).toMatchObject({ changed: 0, retry: 1 });
  expect(retry.files[0].change).toBe("retry");
  const edit = await c.cmd(
    "save",
    JSON.stringify({ ...wf.definition, name: "Renamed" }),
    "--edit",
    wf.id,
    "--version",
    "1",
  );
  expect(edit.version).toBe(2);
  await expect(
    c.cmd("run", wf.id, "--preview", retry.preview, "--retry-skipped"),
  ).rejects.toThrow();
  expect((await c.cmd("preview", wf.id)).counts.skipped).toBe(1);
});

test("a stopped workflow resumes its approved document set and cannot run twice or publish partial results", async () => {
  await using w = await workspace();
  const c = await contracts(w);
  c.write("Two.txt");
  await c.index();
  const second = (await c.records()).items[1];
  await w.run("project", "manual", c.id, second.id, "vendor", second.revision, "Reviewed first");
  const wf = await c.save();
  const { preview } = await c.cmd("preview", wf.id);
  let calls = 0;
  using api = endpoint(() => (++calls === 2 ? "{}" : response));
  await w.run("providers", "set", "local", "--url", api.url, "--model", "demo", "--default");
  const start = () => c.cmd("run", wf.id, "--preview", preview, "--provider", "local");
  const first = await start();
  expect(first.approval.action.name).toContain("Check contracts");
  expect(first.approval.action.fields).toHaveLength(2);
  expect((await c.cmd("show", wf.id)).job).toBe(first.id);
  await expect(start()).rejects.toThrow("already in progress");
  await expect(c.cmd("run", wf.id, "--preview", preview)).rejects.toThrow("already in progress");
  expect(calls).toBe(0);
  await w.run("approve", first.id, first.approval.id);
  await w.status(first.id, "failed");
  const stopped = await c.cmd("show", wf.id);
  expect(stopped.pending).toBeNull();
  expect(stopped.history[0]).toMatchObject({ job: first.id, status: "failed" });
  expect((await c.records()).items[0].cells).toEqual({});
  await w.restart();
  await c.index();
  const resumed = await w.run("resume", first.id);
  expect(resumed.approval.id).not.toBe(first.approval.id);
  expect(resumed.approval.action).toMatchObject({ requests: 1, documents: 1, total: 2 });
  expect(resumed.approval.action.files).toEqual(["Two.txt"]);
  expect(resumed.approval.action.fields.map((f: { id: string }) => f.id)).toEqual(["budget"]);
  expect(calls).toBe(2);
  await w.run("approve", first.id, resumed.approval.id);
  const { result } = await w.status(first.id, "completed");
  expect(result.resumed).toBe(1);
  expect(calls).toBe(3);
  await c.apply(result.run);
  expect((await c.cmd("show", wf.id)).history).toHaveLength(1);
  expect((await c.cmd("preview", wf.id)).total).toBe(0);
  expect((await c.records()).items[1].cells.vendor.manual.value).toBe("Reviewed first");
}, 20000);

test("a scoped stdio connection can propose values without a Rowbin provider or register write access", async () => {
  await using w = await workspace();
  const c = await contracts(w);
  const { id: workflow } = await c.save({ shared: true, fields: ["vendor"] });
  const grant = await rpc(w.home, {
    op: "shareSave",
    root: c.root,
    client: "custom",
    projects: [c.id],
    policy: {
      projectRead: "allow",
      projectWrite: "deny",
      inference: "deny",
      propose: "allow",
      read: "deny",
    },
  });
  await w.configure("servers", [
    { name: "contracts", enabled: true, command: cli, args: grant.config.args },
  ]);
  const tools = JSON.stringify(await w.run("mcp", "tools", "contracts"));
  for (const tool of ["workflows", "workflow_preview", "workflow_propose"])
    expect(tools).toContain(`rowbin_project_${tool}`);
  expect(tools).not.toContain("rowbin_project_workflow_apply");
  expect(tools).not.toContain("rowbin_project_manual");
  const call = async (tool: string, params = {}) => {
    const job = await w.run(
      "mcp",
      "call",
      "contracts",
      `rowbin_project_${tool}`,
      "--arguments",
      JSON.stringify({ project: c.id, ...params }),
    );
    await w.run("approve", job.id, job.approval.id);
    return (await w.status(job.id, "completed")).result;
  };
  const preview = await call("workflow_preview", { workflow });
  const { id: file, revision } = preview.files[0];
  const result = await call("workflow_propose", {
    workflow,
    preview: preview.preview,
    entries: [{ file, revision, field: "vendor", part: 1, quote: "Vendor Apex", value: "Apex" }],
  });
  expect((await c.records()).items[0].cells).toEqual({});
  expect(result.appLink).toStartWith("rowbin://review/");
  await c.apply(result.run);
  expect((await c.records()).items[0].cells.vendor.accepted.evidence.quote).toBe("Vendor Apex");
}, 20000);

test("changing a selected value blocks apply, and a removed view needs repair without widening the input filter", async () => {
  await using w = await workspace();
  const c = await contracts(w);
  c.write("One.md");
  c.write("Other.txt");
  await c.index();
  const layout = async (views: unknown[]) => {
    const { version } = await w.run("project", "show", c.id);
    return w.run(
      "project",
      "layout",
      c.id,
      JSON.stringify({ views }),
      "--version",
      String(version),
    );
  };
  await layout([
    { id: "active", name: "Active agreements", filters: [{ field: "vendor", op: "filled" }] },
  ]);
  await expect(c.save({ credentials: "must not be stored" })).rejects.toThrow();
  const wf = await c.save({ filter: "one", kind: "txt", view: "active" });
  const preview = await c.cmd("preview", wf.id);
  expect(preview.total).toBe(1);
  expect(preview.files[0].name).toBe("One.txt");
  const { run } = await c.cmd("run", wf.id, "--preview", preview.preview);
  const file = preview.files[0];
  const patch = JSON.stringify([{ file: file.id, values: { vendor: "Apex", budget: 2400 } }]);
  await c.cmd("review", run, "--changes", patch, "--version", "1");
  await w.run("project", "manual", c.id, file.id, "vendor", file.revision, "Reviewed by legal");
  await expect(c.apply(run, 2)).rejects.toThrow("changed");
  const record = (await w.run("project", "records", c.id, "--file", file.id)).items[0];
  expect(record.cells.vendor.manual.value).toBe("Reviewed by legal");
  expect(record.cells.budget).toBeUndefined();
  await c.cmd("review", run, "--version", "2", "--discard");
  await layout([]);
  expect((await c.cmd("show", wf.id)).repair).toBeTrue();
  await expect(c.cmd("preview", wf.id)).rejects.toThrow("repair");
  const repaired = await c.cmd(
    "save",
    JSON.stringify({ ...wf.definition, view: "all" }),
    "--edit",
    wf.id,
    "--version",
    "1",
  );
  expect(repaired.repair).toBeFalse();
  expect((await c.cmd("preview", wf.id)).files[0].fields).toEqual(["budget"]);
});

test("reviews use proposed lookup keys, retain edits and keep currency totals separate", async () => {
  await using w = await workspace();
  const c = await contracts(w);
  c.write("Two.txt");
  c.write("Units.csv", "Vendor,Unit\nApex,East\nPine,West\nPine,South\nLake,North\n");
  await c.index();
  const sheet = (await w.run("project", "records", c.id, "--kind", "csv")).items[0].id;
  const { layout, version } = await w.run("project", "show", c.id);
  const fields = [
    layout.fields[0],
    { id: "budget", type: "currency", label: "Budget", currencyField: "code" },
    { id: "code", type: "text", label: "Currency" },
    {
      id: "unit",
      type: "link",
      label: "Unit",
      lookup: { file: sheet, key: "Vendor", display: "Unit", field: "vendor" },
    },
  ];
  await w.run("project", "layout", c.id, JSON.stringify({ fields }), "--version", String(version));
  const wf = await c.save({ fields: ["unit", "budget", "vendor", "code"] });
  const preview = await c.cmd("preview", wf.id);
  const { run } = await c.cmd("run", wf.id, "--preview", preview.preview);
  const [a, b] = preview.files;
  const update = (v: string, ...values: object[]) =>
    c.cmd("review", run, "--version", v, "--changes", JSON.stringify(values));
  const review = await update(
    "1",
    { file: a.id, values: { vendor: "Apex", budget: 200, code: "USD" } },
    { file: b.id, values: { vendor: "Pine", budget: 350, code: "EUR" } },
  );
  expect(review.unresolved).toBe(1);
  expect(JSON.stringify(review.rows[1])).toContain("Multiple rows match");
  const ready = await update("2", { file: b.id, values: { vendor: "Lake" } });
  expect(ready.unresolved).toBe(0);
  expect(ready.projected.budget).toEqual({ USD: 200, EUR: 350 });
  const result = await c.apply(run, 3);
  expect(result.totals).toEqual(ready.projected);
  expect(
    (await w.run("project", "records", c.id, "--file", b.id)).items[0].cells.unit,
  ).toMatchObject({
    state: "accepted",
    value: "North",
    proposed: null,
    accepted: { evidence: { cell: "B5" } },
  });
  expect((await c.cmd("preview", wf.id)).total).toBe(0);
  c.write("Units.csv", "Vendor,Unit\nApex,East\nPine,Other\nPine,South\nLake,North\n");
  await c.index();
  expect((await c.cmd("preview", wf.id)).total).toBe(0);
});

test("save as workflow reuses reviewed local instructions and keeps an unrelated pending suggestion", async () => {
  await using w = await workspace();
  using api = endpoint(() => response);
  await w.run("providers", "set", "local", "--url", api.url, "--model", "demo", "--default");
  const c = await contracts(w);
  const prompt = "Use the agreed vendor name";
  const original = await w.run("project", "extract", c.id, prompt, "--fields", '["vendor"]');
  await w.run("approve", original.id, original.approval.id);
  const { result } = await w.status(original.id, "completed");
  await w.run("project", "run", c.id, result.plan, "--confirm");
  const defaults = () => rpc(w.home, { op: "project", action: "workflow_defaults", project: c.id });
  expect(await defaults()).toMatchObject({ reviewed: [], prompt: null });
  const { id: file, revision, cells } = (await c.records()).items[0];
  const vendor = cells.vendor.proposed;
  expect(vendor.value).toBe("Apex");
  const wf = await c.save({ fields: ["budget"] });
  const preview = await c.cmd("preview", wf.id);
  const { run } = await c.cmd("run", wf.id, "--preview", preview.preview);
  const updated = await c.cmd(
    "review",
    run,
    "--version",
    "1",
    "--changes",
    JSON.stringify([{ file, values: { budget: 2400 } }]),
  );
  await c.apply(run, updated.version);
  const row = (await c.records()).items[0];
  expect(row.cells.vendor.proposed).toEqual(vendor);
  expect(row.cells.budget.value).toBe(2400);
  await w.run(
    "project",
    "review",
    c.id,
    "accept",
    JSON.stringify([{ file, revision, field: "vendor", run: vendor.run }]),
  );
  const prefill = await defaults();
  expect(prefill.prompt).toBe(prompt);
  expect(prefill.reviewed.sort()).toEqual(["budget", "vendor"]);
  const repeat = await c.save();
  expect((await c.cmd("preview", repeat.id)).counts.unchanged).toBe(1);
}, 20000);

test("a paged review commits only once and checks just changed, new and requested skipped inputs on rerun", async () => {
  await using w = await workspace();
  const c = await contracts(w);
  for (let i = 0; i < 100; i++) c.write(`Contract-${i.toString().padStart(3, "0")}.txt`);
  await c.index();
  const wf = await c.save();
  const preview = await c.cmd("preview", wf.id, "--limit", "100");
  expect(preview.total).toBe(101);
  expect(preview.files).toHaveLength(100);
  const next = await c.cmd("preview", wf.id, "--offset", "100");
  expect(next.preview).toBe(preview.preview);
  expect(next.files).toHaveLength(1);
  const { run } = await c.cmd("run", wf.id, "--preview", preview.preview);
  const decisions = preview.files.map(({ id }: { id: string }) => ({
    file: id,
    values: { vendor: "Apex", budget: 2400 },
  }));
  const review = await c.cmd(
    "review",
    run,
    "--version",
    "1",
    "--changes",
    JSON.stringify(decisions),
    "--limit",
    "4",
  );
  expect(review.rows).toHaveLength(4);
  expect(review.unresolved).toBe(1);
  expect(review.firstIssue).toBe(100);
  await expect(c.apply(run, 2)).rejects.toThrow("Resolve");
  const last = await c.cmd(
    "review",
    run,
    "--version",
    "2",
    "--changes",
    JSON.stringify([{ file: next.files[0].id, skip: true }]),
    "--offset",
    "100",
  );
  expect(last.rows[0].name).toBe("One.txt");
  expect(last.projected.budget.USD).toBe(240000);
  const apply = await Promise.allSettled([c.apply(run, 3), c.apply(run, 3)]);
  expect(apply.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect((await c.cmd("show", wf.id)).history).toHaveLength(1);
  c.write(preview.files[0].name, "New terms");
  c.write("Updated.txt");
  await c.index();
  const again = await c.cmd("preview", wf.id);
  expect(again.counts).toMatchObject({ new: 1, changed: 1, unchanged: 99, skipped: 1 });
  expect(again.requests).toBe(1);
  expect((await c.cmd("preview", wf.id, "--retry-skipped")).total).toBe(3);
}, 30000);

test("a corrected key invalidates a dependent match excluded from the workflow before totaling the saved view", async () => {
  await using w = await workspace();
  const c = await contracts(w);
  c.write("Units.csv", "Vendor,Unit\nApex,East\nLake,North\n");
  await c.index();
  const sheet = (await w.run("project", "records", c.id, "--kind", "csv")).items[0].id;
  const { layout, version } = await w.run("project", "show", c.id);
  const fields = [
    ...layout.fields,
    {
      id: "unit",
      type: "link",
      label: "Unit",
      lookup: { file: sheet, key: "Vendor", display: "Unit", field: "vendor" },
    },
  ];
  const views = [{ id: "assigned", name: "Assigned", filters: [{ field: "unit", op: "filled" }] }];
  await w.run(
    "project",
    "layout",
    c.id,
    JSON.stringify({ fields, views }),
    "--version",
    String(version),
  );
  const partial = await c.save({ view: "assigned" });
  const complete = await c.save({ fields: ["unit", "budget", "vendor"], name: "Check all fields" });
  const correct = async (workflow: string, values: object) => {
    const { preview, files } = await c.cmd("preview", workflow);
    const { run } = await c.cmd("run", workflow, "--preview", preview);
    return c.cmd(
      "review",
      run,
      "--version",
      "1",
      "--changes",
      JSON.stringify([{ file: files[0].id, values }]),
    );
  };
  const first = await correct(complete.id, { vendor: "Apex", budget: 200 });
  await c.apply(first.run, first.version);
  const second = await correct(partial.id, { vendor: "Lake" });
  expect(second.current.budget.USD).toBe(200);
  await c.apply(second.run, second.version);
  const live = await rpc(w.home, {
    op: "project",
    action: "records",
    project: c.id,
    view: "assigned",
    summaries: true,
  });
  expect(live.pendingSums.budget.USD).toBe(200);
  expect(second.projected.budget).toEqual(live.sums.budget);
  expect((await c.cmd("preview", complete.id)).counts.matched).toBe(1);
}, 15000);
