import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { rpc } from "./bridge";
import { cli, endpoint, workspace } from "./service";

type Data = Record<string, unknown>;
const shared =
  (home: string, id: string) =>
  (tool: string, args: Data = {}) =>
    rpc(home, { op: "shareCall", id, tool: `rowbin_${tool}`, arguments: args });
test("standalone chat keeps its own history and no files", async () => {
  await using w = await workspace();
  using fake = endpoint(() => "Hello there");
  await w.run("providers", "set", "local", "--model", "unit", "--url", fake.url, "--default");
  const a = await w.run("ask", "Start fresh");
  expect(a.result.answer).toBe("Hello there");
  const b = await rpc(w.home, {
    op: "start",
    mode: "ask",
    prompt: "Continue",
    sources: [],
    thread: a.thread,
  });
  await w.status(b.id, "completed");
  expect(fake.prompts[1]).toContain("Start fresh");
  expect(fake.prompts[1]).not.toContain("rowbin_query");
});
test("shared chat waits before sending a prompt and refuses changed connections", async () => {
  await using w = await workspace();
  using first = endpoint(() => "OK");
  using other = endpoint(() => "Wrong provider");
  await w.run("providers", "set", "local", "--model", "unit", "--url", first.url, "--default");
  const g = await rpc(w.home, { op: "shareSave", root: w.home, client: "custom" });
  const request = shared(w.home, g.id);
  const pending = await request("ask", { prompt: "standalone" });
  const waiting = await w.status(pending.id, "waiting");
  expect(first.prompts).toHaveLength(0);
  const approval = waiting.events.find((e: Data) => e.type === "approval");
  const external = await request("job", { id: pending.id });
  expect(JSON.stringify(external)).not.toContain(approval.id);
  await w.run("providers", "set", "local", "--model", "unit", "--url", other.url);
  await w.run("approve", pending.id, approval.id);
  await w.status(pending.id, "failed");
  expect(other.prompts).toHaveLength(0);
  expect(first.prompts).toHaveLength(0);
  await rpc(w.home, { ...g, op: "shareSave", policy: { ...g.policy, inference: "allow" } });
  const ok = await request("ask", { prompt: "standalone" });
  expect((await w.status(ok.id, "completed")).result.answer).toBe("Wrong provider");
}, 20000);

test("scoped stdio server enforces grants, saves local edits and handles revocation", async () => {
  await using w = await workspace();
  const path = w.file("original.md", "alpha");
  const root = w.home;
  const g = await rpc(root, {
    op: "shareSave",
    client: "custom",
    root,
    policy: { create: "allow", move: "allow", edit: "allow", export: "allow", replace: "deny" },
  });
  expect((await rpc(root, { op: "shareVerify", id: g.id })).verified).toBe(true);
  await w.configure("servers", [
    { name: "broker", enabled: true, command: cli, args: g.config.args },
  ]);
  const real = async (tool: string, args: Data) => {
    const call = await w.run(
      "mcp",
      "call",
      "broker",
      `rowbin_${tool}`,
      "--arguments",
      JSON.stringify(args),
    );
    await w.run("approve", call.id, call.approval.id);
    return (await w.status(call.id, "completed")).result;
  };
  const req = shared(root, g.id);
  expect((await req("list")).some((file: Data) => file.path === "original.md")).toBe(true);
  const task = await rpc(root, {
    op: "shareTask",
    id: g.id,
    version: g.version,
    action: "ask",
    sources: [{ path, revision: (await w.run("status", path)).revision, selection: "lph" }],
  });
  const ref = task.sources[0];
  const initial = await real("inspect", { path: ref.path, range: ref.range });
  const revision = initial.revision;
  expect(revision).toBe(ref.revision);
  expect(initial.sections[0].text.slice(ref.firstCharacter - 1, ref.lastCharacter)).toBe("lph");
  const edit = { path: "original.md", revision, changes: [{ type: "appendText", value: " beta" }] };
  const next = await req("edit", edit);
  expect(next.localVersion).toBeString();
  expect(readFileSync(path, "utf8")).toBe("alpha");
  await expect(req("edit", edit)).rejects.toThrow("Conflict");
  await expect(
    req("replace_original", { path: "original.md", revision: next.revision }),
  ).rejects.toThrow("denied");
  await expect(req("inspect", { path: "../outside.txt" })).rejects.toThrow();
  symlinkSync(path, join(root, "symlink.md"));
  await expect(req("inspect", { path: "symlink.md" })).rejects.toThrow("symlink");
  await req("mkdir", { path: "group" });
  await req("create", { path: "group/new.txt", text: "Hello" });
  await req("move", { path: edit.path, revision: next.revision, to: "group/renamed.md" });
  expect(existsSync(path)).toBe(false);
  const moved = { path: "group/renamed.md" };
  expect((await req("versions", moved)).active).toBe(next.localVersion);
  await req("duplicate", { ...moved, revision: next.revision, to: "copy.md" });
  expect(readFileSync(join(root, "copy.md"), "utf8")).toBe("alpha beta");
  const changed = await rpc(root, {
    ...g,
    op: "shareSave",
    policy: { ...g.policy, edit: "ask", replace: "allow" },
  });
  const pending = await req("edit", { ...edit, ...moved, revision: next.revision });
  const waiting = await w.status(pending.id, "waiting");
  const second = await rpc(root, { op: "shareSave", client: "custom", root });
  await expect(shared(root, second.id)("job", { id: pending.id })).rejects.toThrow("Unknown");
  const approval = waiting.events.find((e: Data) => e.type === "approval");
  await w.run("approve", pending.id, approval.id);
  const result = await w.status(pending.id, "completed");
  expect(result.result.revision).not.toBe(next.revision);
  const publish = await req("replace_original", { ...moved, revision: result.result.revision });
  await w.status(publish.id, "completed");
  expect(readFileSync(join(root, moved.path), "utf8")).toBe("alpha beta beta");
  expect((await rpc(root, { op: "shareLog" })).length).toBeGreaterThan(2);
  await rpc(root, { op: "shareRemove", id: changed.id });
  await expect(req("list")).rejects.toThrow("revoked");
}, 30000);
test("deny and ask policies are enforced on the broker and the wire", async () => {
  await using w = await workspace();
  const root = w.home;
  w.file("a.txt", "test");
  const g = await rpc(root, {
    op: "shareSave",
    root,
    client: "custom",
    policy: { read: "ask", create: "deny", inference: "deny" },
  });
  const tools = await rpc(root, { op: "shareCatalog", id: g.id });
  expect(tools.some((v: Data) => v.name === "rowbin_ask")).toBe(false);
  const req = shared(root, g.id);
  await expect(req("create", { path: "file.txt" })).rejects.toThrow();
  const pending = await req("inspect", { path: "a.txt" });
  await w.status(pending.id, "waiting");
  await rpc(root, { op: "shareRemove", id: g.id });
  await w.status(pending.id, "cancelled");
});

test("project grants isolate extraction plans and file proposals", async () => {
  await using w = await workspace();
  const root = join(w.home, "docs");
  mkdirSync(root);
  w.file("docs/bill.txt", "Supplier Cedar");
  using api = endpoint(() =>
    JSON.stringify({ values: { supplier: { value: "Cedar", ref: 1, quote: "Supplier Cedar" } } }),
  );
  await w.run("providers", "set", "local", "--model", "unit", "--url", api.url, "--default");
  const { id: project } = await w.run("project", "create", "Bills", "--root", root, "--wait");
  const connect = async () =>
    shared(
      w.home,
      (
        await rpc(w.home, {
          op: "shareSave",
          root,
          client: "custom",
          projects: [project],
          policy: { edit: "allow", inference: "allow", projectWrite: "allow" },
        })
      ).id,
    );
  const a = await connect(),
    b = await connect();
  await expect(a("project", { project: "different" })).rejects.toThrow("not shared");
  const info = await a("project", { project });
  expect(info.name).toBe("Bills");
  const preview = await a("project_extract", {
    project,
    fields: [{ id: "supplier", label: "Supplier", type: "text" }],
  });
  const {
    result: { plan },
  } = await w.status(preview.id, "completed");
  expect(plan).toBeString();
  await expect(b("project_batch", { project, plan })).rejects.toThrow("originating grant");
  const batch = await a("project_batch", { project, plan });
  await w.status(batch.id, "completed");
  const [row] = (await a("project_records", { project })).items;
  const corrected = await a("project_manual", {
    project,
    field: "supplier",
    file: row.id,
    revision: row.revision,
    value: "Cedar Ltd",
  });
  expect(corrected.manual).toBe(true);
  const path = "bill.txt";
  const { revision } = await a("inspect", { path });
  const { id } = await a("propose", {
    path,
    revision,
    changes: [{ type: "appendText", value: " Ltd" }],
  });
  expect(await b("proposals")).toHaveLength(0);
  expect((await a("proposals"))[0].path).toBe(path);
  await expect(b("apply", { path, revision, id })).rejects.toThrow("outside");
  expect((await a("apply", { path, revision, id })).status).toBe("applied");
}, 30000);
for (const client of ["codex", "claude"]) {
  test.skipIf(process.env.ROWBIN_CLIENT_TEST !== "1")(
    `isolated registration and removal in ${client}`,
    async () => {
      await using w = await workspace();
      const exe = Bun.which(client);
      if (!exe) throw Error(`Install ${client}`);
      await w.run("providers", "set", client, "--command", exe);
      const g = await rpc(w.home, { op: "shareSave", client, root: w.home });
      expect((await rpc(w.home, { op: "shareInstall", id: g.id })).verified).toBe(true);
      expect((await rpc(w.home, { op: "shareVerify", id: g.id })).tools).toBeGreaterThan(10);
      expect((await rpc(w.home, { op: "shareRemove", id: g.id })).removed).toBe(true);
    },
    90000,
  );
}

test("clipboard handoff resolves an excerpt to a relative location without starting a job", async () => {
  await using w = await workspace();
  const path = w.file("Report.md", "Project Mercury\nApproved: confidential discount.\n");
  const g = await rpc(w.home, { op: "shareSave", client: "custom", root: w.home });
  const revision = (await w.run("status", path)).revision;
  const copy = (pick: string, version = g.version) =>
    rpc(w.home, {
      op: "shareTask",
      id: g.id,
      version,
      action: "ask",
      sources: [{ path, revision, selection: pick }],
    });
  const task = await copy("confidential discount");
  expect(task.connection).toBe(g.name);
  expect(task.sources).toEqual([
    {
      path: "Report.md",
      revision,
      range: "2",
      unit: "line",
      firstCharacter: 11,
      lastCharacter: 31,
    },
  ]);
  for (const content of [w.home, "Mercury", "confidential", g.version, g.id])
    expect(JSON.stringify(task)).not.toContain(content);
  expect(await rpc(w.home, { op: "jobs" })).toEqual([]);
  expect(await rpc(w.home, { op: "shareLog" })).toEqual([]);
  await expect(copy("not in document")).rejects.toThrow("select");
  await expect(copy("Report", "old")).rejects.toThrow("changed");
  await rpc(w.home, { op: "shareRemove", id: g.id });
  await expect(copy("discount")).rejects.toThrow("revoked");
});

test("clipboard comparison validates every reference including pages, cells and paragraphs", async () => {
  await using w = await workspace();
  const g = await rpc(w.home, { op: "shareSave", root: w.home, client: "custom" });
  const task = async (...sources: Data[]) =>
    rpc(w.home, { op: "shareTask", action: "compare", id: g.id, version: g.version, sources });
  const csv = w.file("List.csv", "Name,Amount\nPine,875\n");
  const xlsx = join(w.home, "Expenses.xlsx");
  const docx = join(w.home, "Invoice.docx");
  for (const file of [docx, xlsx]) await w.run("new", file);
  const prop = await w.run(
    "propose",
    docx,
    "--changes",
    JSON.stringify([{ type: "appendText", value: "Ref 7810." }]),
  );
  await w.run("apply", prop.id);
  const pdf = join(w.home, "Statement.pdf");
  copyFileSync(join(import.meta.dir, "fixtures/reader.pdf"), pdf);
  const source = async (path: string) => ({
    path,
    revision: (await w.run("status", path)).revision,
  });
  const [data, doc, book, scan] = await Promise.all([csv, docx, xlsx, pdf].map(source));
  const out = await task(
    { ...data, range: "A1:B2" },
    { ...book, sheet: "Sheet1", range: "A1" },
    { ...scan, range: "2:3" },
    { ...doc, selection: "7810" },
  );
  expect(out.sources.map((s: Data) => s.range)).toEqual(["A1:B2", "A1", "2:3", "1"]);
  expect(out.sources[1].sheet).toBe("Sheet1");
  expect(out.sources[3].unit).toBe("paragraph");
  expect(JSON.stringify(out)).not.toContain("Ref 7810");
  await expect(task(data, { ...book, sheet: "Other" })).rejects.toThrow("worksheet");
  await expect(task(data, { ...scan, range: "564" })).rejects.toThrow("pages");
  const amount = await task(data, { ...scan, range: "2", selection: "5842" });
  expect(amount.sources[1].range).toBe("2");
  expect(amount.sources[1].firstCharacter).toBeGreaterThan(0);
  await expect(task({ ...data, range: "@B" }, doc)).rejects.toThrow();
  w.file("List.csv", "New\n95\n");
  await expect(task(doc, data)).rejects.toThrow("changed");
}, 30000);

test("clipboard project references follow the current grant, layout and reviewed register", async () => {
  await using w = await workspace();
  w.file("Alpha.txt", "private summary");
  const p = await w.run("project", "create", "Confidential client", "--root", w.home, "--wait");
  const policy = { inference: "deny", projectWrite: "ask" };
  let g = await rpc(w.home, {
    op: "shareSave",
    client: "custom",
    root: w.home,
    projects: [p.id],
    policy,
  });
  const copy = (project: Data, view = "monthly", action = "chart") =>
    rpc(w.home, {
      op: "shareTask",
      id: g.id,
      version: g.version,
      project: project.id,
      projectVersion: project.version,
      epoch: project.epoch,
      view,
      action,
    });
  await w.run(
    "project",
    "layout",
    p.id,
    JSON.stringify({ views: [{ id: "monthly", name: "Monthly", group: "kind" }] }),
    "--version",
    String(p.version),
  );
  const latest = await w.run("project", "show", p.id);
  const task = await copy(latest);
  expect(task).toMatchObject({
    project: p.id,
    projectVersion: latest.version,
    view: "monthly",
    connection: g.name,
  });
  expect((await shared(w.home, g.id)("project", { project: p.id })).epoch).toBe(latest.epoch);
  expect(JSON.stringify(task)).not.toContain("Confidential");
  expect(JSON.stringify(task)).not.toContain(w.home);
  await expect(copy(p)).rejects.toThrow("changed");
  await expect(copy({ ...latest, epoch: -1 })).rejects.toThrow("changed");
  await expect(copy(latest, "hidden")).rejects.toThrow("view");
  g = await rpc(w.home, { ...g, op: "shareSave", policy: { ...policy, projectWrite: "deny" } });
  // A chart is now a separate proposal, not a write to the project page.
  await expect(copy(latest, "monthly", "summary")).rejects.toThrow("denied");
  await expect(copy(latest, "monthly", "view")).rejects.toThrow("denied");
  expect((await copy(latest)).project).toBe(p.id);
  g = await rpc(w.home, { ...g, op: "shareSave", policy: { ...policy, propose: "deny" } });
  await expect(copy(latest)).rejects.toThrow("denied");
  expect((await copy(latest, "monthly", "view")).project).toBe(p.id);
  expect((await copy(latest, "monthly", "ask")).project).toBe(p.id);
  g = await rpc(w.home, { ...g, op: "shareSave", projects: [], policy });
  await expect(copy(latest)).rejects.toThrow("not shared");
});

test("clipboard task rejects scope widening and ambiguous selections", async () => {
  await using w = await workspace();
  const root = join(w.home, "Data");
  mkdirSync(root);
  const file = w.file("Data/Test.txt", "two words\ntwo words\n");
  const src = { path: file, revision: (await w.run("status", file)).revision };
  const g = await rpc(w.home, {
    op: "shareSave",
    client: "custom",
    root,
    policy: { propose: "deny" },
  });
  const send = (action: string, sources: Data[]) =>
    rpc(w.home, { op: "shareTask", id: g.id, version: g.version, sources, action });
  await expect(send("transform", [src])).rejects.toThrow("denied");
  await expect(send("ask", [{ ...src, selection: "two words" }])).rejects.toThrow("uniquely");
  for (const invalid of [
    { selection: ["two words"] },
    { range: 2 },
    { character: 3 },
    { sheet: "Sheet1" },
    { selection: "two words", line: 1, character: 1, range: "2" },
  ])
    await expect(send("ask", [{ ...src, ...invalid }])).rejects.toThrow();
  await expect(send("compare", [src])).rejects.toThrow("two files");
  await expect(send("compare", [src, src])).rejects.toThrow("different");
  await expect(send("ask", [{ ...src, path: join(w.home, "Private.txt") }])).rejects.toThrow(
    "outside",
  );
  symlinkSync(file, join(root, "Alias.txt"));
  await expect(send("ask", [{ ...src, path: join(root, "Alias.txt") }])).rejects.toThrow("symlink");
  await expect(send("unknown", [src])).rejects.toThrow("Unsupported");
});

test("activity distinguishes immediate MCP reads from jobs that need a decision", async () => {
  await using w = await workspace();
  const path = w.file("Tasks.md", "Draft");
  const g = await rpc(w.home, { op: "shareSave", root: w.home, client: "custom" });
  const call = shared(w.home, g.id);
  const { revision } = await call("inspect", { path: "Tasks.md" });
  const job = await call("edit", {
    path: "Tasks.md",
    revision,
    changes: [{ type: "appendText", value: " ready" }],
  });
  const wait = await w.status(job.id, "waiting");
  const recent = await rpc(w.home, { op: "jobs" });
  expect(recent[0]).toMatchObject({
    id: job.id,
    client: "custom",
    shareTool: "edit",
    path,
    status: "waiting",
  });
  expect(await rpc(w.home, { op: "inbox" })).toMatchObject({ waiting: 1, running: 0 });
  await w.run("approve", job.id, wait.events.at(-1).id);
  await w.status(job.id, "completed");
  // A review-only query must return every waiting job even without history.
  expect(await rpc(w.home, { op: "jobs", historyLimit: 0 })).toEqual([]);
  expect(await rpc(w.home, { op: "shareLog", historyLimit: 0 })).toEqual([]);
  const next = await call("edit", {
    path: "Tasks.md",
    revision: (await w.run("status", path)).revision,
    changes: [{ type: "appendText", value: " more" }],
  });
  await w.status(next.id, "waiting");
  const approvals = await rpc(w.home, { op: "jobs", historyLimit: 0 });
  expect(approvals.map((j: Data) => j.id)).toEqual([next.id]);
  const withHistory = await rpc(w.home, { op: "jobs", historyLimit: 1 });
  expect(withHistory.map((j: Data) => j.id)).toEqual([next.id, job.id]);
  await w.run("cancel", next.id);
  const log = await rpc(w.home, { op: "shareLog" });
  expect(log.find((item: Data) => item.job === job.id)).toMatchObject({ tool: "edit" });
  const sync = await rpc(w.home, { op: "shareLog", immediate: true });
  expect(sync).toMatchObject([{ tool: "inspect", client: "custom", result: "completed" }]);
  expect(sync[0].seq).toBeNumber();
  expect((await w.run("inspect", path)).sections[0].text).toBe("Draft ready");
  expect(readFileSync(path, "utf8")).toBe("Draft");
}, 20000);

test("clipboard handles whole lines, Unicode, and duplicate excerpts with verified positions", async () => {
  await using w = await workspace();
  const path = w.file("Notes.md", "🐦 Goods\r\n🐦 Goods\r\nLast\r\n");
  const revision = (await w.run("status", path)).revision;
  const g = await rpc(w.home, { op: "shareSave", root: w.home, client: "custom" });
  const prepare = (selection: string, line?: number, character?: number) =>
    rpc(w.home, {
      op: "shareTask",
      id: g.id,
      version: g.version,
      action: "ask",
      sources: [{ path, revision, selection, line, character }],
    });
  expect((await prepare("🐦 Goods\nLast\n")).sources[0]).toMatchObject({
    range: "2:3",
    firstCharacter: 1,
    lastCharacter: 4,
  });
  expect((await prepare("Goods", 2, 3)).sources[0]).toMatchObject({
    range: "2",
    firstCharacter: 3,
    lastCharacter: 7,
  });
  await expect(prepare("Goods", 1, 2)).rejects.toThrow("select");
  await expect(prepare("🐦", 999, 1)).rejects.toThrow("select");
  await expect(prepare("Goods")).rejects.toThrow("uniquely");
  await expect(prepare("\n")).rejects.toThrow("select");
});

test("project actions refuse a stale register before running a model or query", async () => {
  await using w = await workspace();
  w.file("Note.txt", "data");
  const p = await w.run("project", "create", "Actions", "--root", w.home, "--wait");
  const stale = { project: p.id, projectVersion: p.version, epoch: p.epoch + 1 };
  await expect(
    rpc(w.home, { op: "start", mode: "projectChat", prompt: "New summary", ...stale }),
  ).rejects.toThrow("Project changed");
  await expect(
    rpc(w.home, { op: "project", action: "query", ...stale, sql: "SELECT * FROM data" }),
  ).rejects.toThrow("Project changed");
  expect(await rpc(w.home, { op: "jobs" })).toHaveLength(0);
});

test("single desktop actions tell the provider which operation was selected", async () => {
  await using w = await workspace();
  using api = endpoint(() => JSON.stringify({ answer: "Okay." }));
  await w.run("providers", "set", "local", "--model", "unit", "--url", api.url, "--default");
  const path = w.file("Agreement.md", "Harbor · May");
  for (const intent of ["extract", "transform", "summarize"]) {
    const job = await rpc(w.home, {
      op: "start",
      mode: "ask",
      sources: [{ path }],
      prompt: "the supplier",
      intent,
    });
    const done = await w.status(job.id, "completed");
    expect(done.request.prompt).toBe("the supplier");
    expect(api.prompts.at(-1)).toContain(`Selected action: ${intent}`);
  }
  const p = await w.run("project", "create", "Orders", "--root", w.home, "--wait");
  const job = await rpc(w.home, {
    op: "start",
    mode: "projectChat",
    project: p.id,
    intent: "view",
    prompt: "Only PDF files",
  });
  await w.status(job.id, "completed");
  expect(api.prompts.at(-1)).toContain("Selected action: view");
  expect(api.prompts.at(-1)).toContain("rowbin_create_view");
}, 20000);
