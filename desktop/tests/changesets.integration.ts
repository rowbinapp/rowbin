import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { rpc } from "./bridge";
import { cli, workspace } from "./service";

test("a local change set survives restart without touching files and can be rejected", async () => {
  await using w = await workspace();
  const path = w.file("note.md", "old");
  const to = join(w.home, "renamed.md");
  const operations = [{ type: "move", path, to }];
  const input = w.file("plan.json", JSON.stringify({ title: "Rename notes", operations }));
  const set = await w.run("changes", "plan", "--file", input);
  expect(set).toMatchObject({
    title: "Rename notes",
    status: "pending",
    version: 1,
    counts: { selected: 1, conflicts: 0 },
  });
  expect(set.operations[0]).toMatchObject({
    ...operations[0],
    selected: true,
    revision: (await w.run("status", path)).revision,
  });
  expect(set.appLink).toStartWith("rowbin://changeset/");
  await w.restart();
  expect(await rpc(w.home, { op: "resolveLink", url: set.appLink })).toMatchObject({
    kind: "changeset",
    id: set.id,
  });
  expect(await w.run("changes", "list")).toMatchObject([{ id: set.id, status: "pending" }]);
  expect(await w.run("changes", "show", set.id)).toMatchObject(set);
  await expect(w.run("changes", "reject", set.id, "--version", "2")).rejects.toThrow("Conflict");
  const rejected = await w.run("changes", "reject", set.id, "--version", "1");
  expect(rejected.status).toBe("rejected");
  expect(existsSync(to)).toBeFalse();
  expect(readFileSync(path, "utf8")).toBe("old");
});

test("nested plans validate the whole selection and only apply the reviewed version", async () => {
  await using w = await workspace();
  const path = w.file("note.md", "draft");
  const second = w.file("another.md", "other");
  const occupied = w.file("in-use.md", "third");
  const folder = join(w.home, "new", "group");
  const to = join(folder, "one.md");
  const file = (ops: unknown[]) =>
    w.file("input.json", JSON.stringify({ title: "Group notes", operations: ops }));
  const operations = [
    { type: "mkdir", path: folder },
    { type: "move", path, to },
    { type: "move", path: second, to: occupied },
  ];
  const set = await w.run("changes", "plan", "--file", file(operations));
  expect(set.counts).toMatchObject({ total: 4, conflicts: 1 });
  expect(set.operations.at(-1).conflict).toContain("exists");
  expect(existsSync(folder)).toBeFalse();
  const apply = (...flags: string[]) =>
    w.run("changes", "apply", set.id, "--version", String(set.version), ...flags);
  await expect(apply()).rejects.toThrow("--confirm");
  await expect(apply("--confirm")).rejects.toThrow("Conflict");
  expect(existsSync(folder)).toBeFalse();
  const edit = set.operations.map(({ type, path, to, revision }: Record<string, unknown>) => ({
    type,
    path,
    to,
    revision,
  }));
  edit[3].to = to;
  const preview = await rpc(w.home, {
    op: "changes",
    action: "preview",
    id: set.id,
    version: 1,
    plan: { operations: edit },
  });
  expect(preview.counts.conflicts).toBe(2);
  edit[3].selected = false;
  const v2 = await w.run("changes", "revise", set.id, "--version", "1", "--file", file(edit));
  expect(v2.version).toBe(2);
  expect(v2.counts.selected).toBe(3);
  await expect(apply("--confirm")).rejects.toThrow("Conflict");
  const result = await w.run("changes", "apply", set.id, "--version", "2", "--confirm");
  expect(result).toMatchObject({ status: "completed", counts: { completed: 3, skipped: 1 } });
  expect(readFileSync(to, "utf8")).toBe("draft");
  expect(readFileSync(second, "utf8")).toBe("other");
  expect(readFileSync(occupied, "utf8")).toBe("third");
  expect(existsSync(path)).toBeFalse();
});

test("undo reviews successful moves in reverse and safely skips changed or occupied originals", async () => {
  await using w = await workspace();
  const folder = join(w.home, "sorted");
  const files = ["one.md", "two.txt", "three.zip"].map((name) => ({
    type: "move",
    path: w.file(name, name),
    to: join(folder, name),
  }));
  const file = w.file(
    "batch.json",
    JSON.stringify({ operations: [{ type: "mkdir", path: folder }, ...files] }),
  );
  const set = await w.run("changes", "plan", "--file", file);
  const post = await w.run("changes", "apply", set.id, "--version", "1", "--confirm");
  expect(post.counts.completed).toBe(4);
  w.file("sorted/two.txt", "new version");
  w.file("one.md", "reused");
  const undo = await w.run("changes", "undo", set.id);
  expect(undo).toMatchObject({
    status: "pending",
    undoOf: set.id,
    counts: { total: 3, conflicts: 2, selected: 1 },
  });
  expect(undo.operations[0]).toMatchObject({ path: files[2].to, to: files[2].path });
  expect(existsSync(files[2].path)).toBeFalse();
  expect((await w.run("changes", "undo", set.id)).id).toBe(undo.id);
  const done = await w.run("changes", "apply", undo.id, "--version", "1", "--confirm");
  expect(done.counts.completed).toBe(1);
  expect(readFileSync(files[0].path, "utf8")).toBe("reused");
  expect(readFileSync(files[0].to, "utf8")).toBe("one.md");
  expect(readFileSync(files[1].to, "utf8")).toBe("new version");
  expect(readFileSync(files[2].path, "utf8")).toBe("three.zip");
  expect(existsSync(folder)).toBeTrue();
  expect((await w.run("changes", "show", set.id)).counts.undone).toBe(1);
  expect((await w.run("changes", "undo", set.id)).counts.total).toBe(2);
});

type Data = Record<string, unknown>;
const connection = (home: string, id: string) => (tool: string, args: Data) =>
  rpc(home, { op: "shareCall", id, tool: `rowbin_${tool}`, arguments: args });

test("even a trusted MCP connection can only propose and inspect its own scoped batch", async () => {
  await using w = await workspace();
  const path = w.file("sample.txt", "from grant");
  const share = () =>
    rpc(w.home, {
      op: "shareSave",
      root: w.home,
      client: "custom",
      policy: { move: "allow", create: "allow" },
    });
  const g = await share();
  const client = connection(w.home, g.id);
  const other = connection(w.home, (await share()).id);
  const { revision } = await client("status", { path: "sample.txt" });
  const move = { type: "move", path: "sample.txt", to: "Invoices/Dec/sample.txt", revision };
  const propose = (op: Data) =>
    client("propose_changeset", {
      title: "Tidy inbox",
      operations: [{ type: "mkdir", path: "Invoices/Dec" }, op],
    });
  const set = await propose(move);
  expect(set.status).toBe("pending");
  expect(set.appLink).toStartWith("rowbin://changeset/");
  expect(set.counts.total).toBe(3);
  expect(set.operations.at(-1)).toMatchObject(move);
  expect(JSON.stringify(set)).not.toContain(w.home);
  expect(existsSync(join(w.home, "Invoices"))).toBeFalse();
  expect(await rpc(w.home, { op: "resolveLink", url: set.appLink })).toMatchObject({
    kind: "changeset",
    id: set.id,
  });
  expect((await client("get_changeset", { id: set.id })).status).toBe("pending");
  await expect(other("get_changeset", { id: set.id })).rejects.toThrow();
  for (const tool of [
    "apply_changeset",
    "undo_changeset",
    "approve_changeset",
    "reject_changeset",
  ]) {
    await expect(client(tool, { id: set.id })).rejects.toThrow();
  }
  for (const bad of [
    { to: "../outside.txt" },
    { to: path },
    { to: ".hidden/file.txt" },
    { revision: "" },
    { type: "trash" },
    { share: "bypass" },
    { to: "workspace.sqlite3" },
  ]) {
    await expect(propose({ ...move, ...bad })).rejects.toThrow();
  }
  const plan = await w.run("changes", "show", set.id);
  expect(plan.operations.at(-1).to).toBe(move.to);
  expect(plan.root).toBe(w.home);
  const updated = await rpc(w.home, {
    op: "changes",
    action: "revise",
    id: set.id,
    version: 1,
    plan: {
      operations: [
        { type: "mkdir", path: "Invoices" },
        { type: "mkdir", path: "Invoices/Dec" },
        { ...move, to: "Invoices/Dec/corrected.txt" },
      ],
    },
  });
  await w.run("changes", "apply", set.id, "--version", String(updated.version), "--confirm");
  const done = await client("get_changeset", { id: set.id });
  expect(done.status).toBe("completed");
  expect(JSON.stringify(done)).not.toContain(w.home);
  expect(done.operations.at(-1).to).toBe("Invoices/Dec/corrected.txt");
  expect(readFileSync(join(w.home, done.operations.at(-1).to), "utf8")).toBe("from grant");
  expect(existsSync(path)).toBeFalse();
  await rpc(w.home, { op: "shareRemove", id: g.id });
  await expect(rpc(w.home, { op: "resolveLink", url: set.appLink })).rejects.toThrow();
  const undo = await w.run("changes", "undo", set.id);
  await w.run("changes", "apply", undo.id, "--version", "1", "--confirm");
  expect(readFileSync(path, "utf8")).toBe("from grant");
});

test("organization accepts 100 checked sources and concurrent approvals have one winner", async () => {
  await using w = await workspace();
  const g = await rpc(w.home, { op: "shareSave", root: w.home, client: "custom" });
  const sources = Array.from({ length: 100 }, (_, i) => ({
    path: w.file(`n${i}.txt`, "sample"),
    revision: "",
  }));
  const revision = (await w.run("status", sources[0].path)).revision;
  for (const source of sources) source.revision = revision;
  const task = (items: typeof sources) =>
    rpc(w.home, {
      op: "shareTask",
      id: g.id,
      version: g.version,
      action: "organize",
      sources: items,
    });
  const ref = await task(sources);
  expect(ref.sources).toHaveLength(100);
  await expect(task([...sources, sources[0]])).rejects.toThrow();
  const client = connection(w.home, g.id);
  const operations = ref.sources.map(({ path, revision }: { path: string; revision: string }) => ({
    type: "move",
    path,
    revision,
    to: `done-${path}`,
  }));
  await expect(
    client("propose_changeset", { title: "Too many", operations: [...operations, operations[0]] }),
  ).rejects.toThrow();
  const batch = await client("propose_changeset", { title: "Archive", operations });
  expect(batch.counts.conflicts).toBe(0);
  const args = ["--json", "changes", "apply", batch.id, "--version", "1", "--confirm"];
  const attempts = await Promise.all([w.exec(args), w.exec(args)]);
  expect(attempts.map((x) => x.code).sort()).toEqual([0, 3]);
  const result = await client("get_changeset", { id: batch.id });
  expect(result.counts.completed).toBe(100);
  for (const op of operations) expect(readFileSync(join(w.home, op.to), "utf8")).toBe("sample");
  const back = await w.run("changes", "undo", batch.id);
  expect(back.counts.selected).toBe(100);
  await w.run("changes", "apply", back.id, "--version", "1", "--confirm");
  expect((await client("get_changeset", { id: batch.id })).status).toBe("undone");
  for (const source of sources) expect(existsSync(source.path)).toBeTrue();
}, 45000);

test("revoked and narrowed grants remove pending reviews and block reuse before publication", async () => {
  await using w = await workspace();
  const path = w.file("move.txt", "ok");
  const opaque = w.file("move.zip", "archive");
  const share = await rpc(w.home, { op: "shareSave", root: w.home, client: "custom" });
  const client = connection(w.home, share.id);
  const propose = () =>
    client("propose_changeset", {
      title: "Rename files",
      operations: [{ type: "move", path: "move.txt", to: "ok.txt", revision: rev }],
    });
  const rev = (await w.run("status", path)).revision;
  await expect(
    client("propose_changeset", {
      title: "Not allowed",
      operations: [
        {
          type: "move",
          path: "move.zip",
          to: "ok.zip",
          revision: (await w.run("status", opaque)).revision,
        },
      ],
    }),
  ).rejects.toThrow();
  const set = await propose();
  expect((await rpc(w.home, { op: "inbox" })).changeSets).toBe(1);
  const updated = await rpc(w.home, {
    ...share,
    op: "shareSave",
    policy: { move: "deny", create: "deny" },
  });
  expect((await rpc(w.home, { op: "inbox" })).changeSets).toBe(0);
  expect((await w.run("changes", "show", set.id)).status).toBe("revoked");
  await expect(client("get_changeset", { id: set.id })).rejects.toThrow();
  await expect(propose()).rejects.toThrow();
  await expect(w.run("changes", "apply", set.id, "--version", "1", "--confirm")).rejects.toThrow();
  await rpc(w.home, { ...updated, op: "shareSave", policy: { move: "allow", create: "deny" } });
  await expect(
    client("propose_changeset", {
      title: "No creation",
      operations: [{ type: "mkdir", path: "new" }],
    }),
  ).rejects.toThrow();
  await expect(client("get_changeset", { id: set.id })).rejects.toThrow();
  const next = await propose();
  await rpc(w.home, { op: "shareRemove", id: updated.id });
  await expect(w.run("changes", "apply", next.id, "--version", "1", "--confirm")).rejects.toThrow();
  expect(existsSync(path)).toBeTrue();
  expect(existsSync(join(w.home, "ok.txt"))).toBeFalse();
});

test("moves keep project record identity when the old path is reused before reindexing", async () => {
  await using w = await workspace();
  const root = join(w.home, "project");
  mkdirSync(root);
  const path = w.file("project/Old.md", "original value");
  const to = join(root, "New.md");
  const project = await w.run("project", "create", "Cases", "--root", root, "--wait");
  const records = async () => (await w.run("project", "records", project.id)).items;
  const [before] = await records();
  await w.run("project", "pause", project.id);
  const set = await rpc(w.home, {
    op: "changes",
    action: "plan",
    plan: { operations: [{ type: "move", path, to }] },
  });
  const result = await rpc(w.home, {
    op: "changes",
    action: "apply",
    id: set.id,
    version: 1,
    confirm: true,
  });
  expect(result.status).toBe("completed");
  w.file("project/Old.md", "unrelated");
  await w.run("project", "resume", project.id, "--wait");
  const after = await records();
  expect(after.find((r: Data) => r.id === before.id).name).toBe("New.md");
  expect(after).toHaveLength(2);
}, 20000);

test("local review warns about sharing and project scope changes and rechecks them on apply", async () => {
  await using w = await workspace();
  const root = join(w.home, "work");
  const shared = join(w.home, "out");
  mkdirSync(root);
  mkdirSync(shared);
  const path = w.file("work/private.txt", "personal");
  const to = join(shared, "private.txt");
  await w.run("project", "create", "Cases", "--root", root, "--wait");
  const plan = { operations: [{ type: "move", path, to }] };
  const set = await rpc(w.home, { op: "changes", action: "plan", plan });
  expect(set.operations[0].warnings.join(" ")).toContain("Cases");
  await rpc(w.home, { op: "shareSave", root: shared, client: "custom" });
  await expect(w.run("changes", "apply", set.id, "--version", "1", "--confirm")).rejects.toThrow(
    "Conflict",
  );
  const refreshed = await w.run("changes", "show", set.id);
  expect(refreshed).toMatchObject({ version: 1, needsReview: true });
  expect(refreshed.operations[0].warnings.join(" ")).toContain("shared");
  const next = await rpc(w.home, { op: "changes", action: "revise", id: set.id, version: 1, plan });
  expect(next.operations[0].warnings.join(" ")).toContain("shared");
  expect(existsSync(to)).toBeFalse();
  expect((await w.run("changes", "apply", set.id, "--version", "2", "--confirm")).status).toBe(
    "completed",
  );
}, 20000);

test("stdio tools return one review link and respect fixed roots and revoked grants", async () => {
  await using w = await workspace();
  const root = join(w.home, "shared");
  mkdirSync(root);
  const path = w.file("shared/note.md", "through stdio");
  const g = await rpc(w.home, { op: "shareSave", root, client: "custom" });
  const server = (name: string, ...args: string[]) => ({
    name,
    command: cli,
    enabled: true,
    args: ["mcp", "serve", ...args],
  });
  await w.configure("servers", [server("fixed", "--root", root), server("grant", "--share", g.id)]);
  const fixed = JSON.stringify(await w.run("mcp", "tools", "fixed"));
  const catalog = JSON.stringify(await w.run("mcp", "tools", "grant"));
  expect(fixed).not.toContain("changeset");
  for (const name of ["propose_changeset", "get_changeset"])
    expect(catalog).toContain(`rowbin_${name}`);
  const call = async (name: string, args: Data) => {
    const task = await w.run(
      "mcp",
      "call",
      "grant",
      `rowbin_${name}`,
      "--arguments",
      JSON.stringify(args),
    );
    await w.run("approve", task.id, task.approval.id);
    return (await w.status(task.id, "completed")).result;
  };
  const proposal = await call("propose_changeset", {
    title: "Tidy files",
    operations: [
      {
        type: "move",
        path: "note.md",
        to: "report.md",
        revision: (await w.run("status", path)).revision,
      },
    ],
  });
  expect(proposal.status).toBe("pending");
  expect(JSON.stringify(proposal)).not.toContain(root);
  expect((await call("get_changeset", { id: proposal.id })).appLink).toBe(proposal.appLink);
  expect(existsSync(path)).toBeTrue();
  await w.run("changes", "apply", proposal.id, "--version", "1", "--confirm");
  expect((await call("get_changeset", { id: proposal.id })).counts.completed).toBe(1);
  await rpc(w.home, { op: "shareRemove", id: g.id });
  await expect(w.run("mcp", "tools", "grant")).rejects.toThrow();
}, 45000);

test("a resolved conflict still needs a saved review and show JSON can be revised on stdin", async () => {
  await using w = await workspace();
  const path = w.file("before.txt", "original");
  const to = w.file("taken.txt", "keep");
  const set = await rpc(w.home, {
    op: "changes",
    action: "plan",
    plan: { operations: [{ type: "move", path, to }] },
  });
  expect(set.counts.conflicts).toBe(1);
  renameSync(to, join(w.home, "elsewhere.txt"));
  const old = await w.exec(["--json", "changes", "apply", set.id, "--version", "1", "--confirm"]);
  expect(old.code).toBe(3);
  expect(existsSync(path)).toBeTrue();
  const current = await w.run("changes", "show", set.id);
  expect(current).toMatchObject({ version: 1, needsReview: true, counts: { conflicts: 0 } });
  const revised = await w.exec(
    ["--json", "changes", "revise", set.id, "--version", "1", "--file", "-"],
    current,
  );
  expect(revised.code).toBe(0);
  expect(JSON.parse(revised.output)).toMatchObject({ version: 2, needsReview: false });
  const result = await w.run("changes", "apply", set.id, "--version", "2", "--confirm");
  expect(result).toMatchObject({ version: 2, status: "completed" });
  expect(readFileSync(to, "utf8")).toBe("original");
});

test("replaced sources and folders stay blocked even for same bytes, and unsafe rows can be skipped", async () => {
  await using w = await workspace();
  const source = w.file("one.txt", "first");
  const second = w.file("two.txt", "second");
  const third = w.file("three.txt", "third");
  const ok = w.file("ok.txt", "ok");
  const folder = join(w.home, "archive");
  mkdirSync(folder);
  const grant = await rpc(w.home, { op: "shareSave", root: w.home, client: "custom" });
  const client = connection(w.home, grant.id);
  const operations = await Promise.all(
    ["one.txt", "two.txt", "three.txt", "ok.txt"].map(async (path) => ({
      type: "move",
      path,
      revision: (await client("status", { path })).revision,
      to: path === "three.txt" ? "archive/three.txt" : `sorted-${path}`,
    })),
  );
  const set = await client("propose_changeset", { title: "Tidy files", operations });
  renameSync(source, join(w.home, "retired.txt"));
  w.file("one.txt", "first");
  unlinkSync(second);
  symlinkSync(third, second);
  renameSync(folder, join(w.home, "retired"));
  mkdirSync(folder);
  const current = await w.run("changes", "show", set.id);
  expect(current.counts.conflicts).toBe(3);
  expect((await client("get_changeset", { id: set.id })).counts.conflicts).toBe(3);
  await expect(w.run("changes", "apply", set.id, "--version", "1", "--confirm")).rejects.toThrow(
    "Conflict",
  );
  for (const row of current.operations) row.selected = !row.conflict;
  const revise = await w.exec(
    ["--json", "changes", "revise", set.id, "--version", "1", "--file", "-"],
    current,
  );
  expect(revise.code).toBe(0);
  const result = await w.run("changes", "apply", set.id, "--version", "2", "--confirm");
  expect(result).toMatchObject({ status: "completed", counts: { completed: 1, skipped: 3 } });
  expect(existsSync(ok)).toBeFalse();
  expect(readFileSync(join(w.home, "sorted-ok.txt"), "utf8")).toBe("ok");
  for (const path of [source, second, third]) expect(existsSync(path)).toBeTrue();
});

test("malformed operations and denied formats cannot enter an MCP permission queue", async () => {
  await using w = await workspace();
  const path = w.file("note.txt", "source");
  const rev = (await w.run("status", path)).revision;
  const g = await rpc(w.home, {
    op: "shareSave",
    root: w.home,
    client: "custom",
    policy: { propose: "ask" },
  });
  const client = connection(w.home, g.id);
  const move = { type: "move", path: "note.txt", to: "final.txt", revision: rev };
  const propose = (operations: Data[], title = "Notes") =>
    client("propose_changeset", { operations, title });
  for (const ops of [
    [],
    [{ ...move, selected: null }],
    [{ ...move, selected: true }],
    [{ ...move, revision: null }],
    [{ type: "mkdir", path: "a", to: null }],
    [{ type: "mkdir", path: "a", revision: rev }],
    [{ type: "move", path: "note.txt", revision: rev }],
    [{ ...move, to: "private.zip" }],
    [{ ...move, path: "workspace.sqlite3" }],
    Array(101).fill(move),
  ])
    await expect(propose(ops)).rejects.toThrow();
  for (const title of ["  ", "\n", "n".repeat(161)])
    await expect(propose([move], title)).rejects.toThrow();
  expect((await w.run("changes", "list")).length).toBe(0);
  const job = await propose([move]);
  const pending = await w.status(job.id, "waiting");
  const approval = pending.events.find((e: Data) => e.type === "approval");
  await w.run("approve", job.id, approval.id);
  const result = (await w.status(job.id, "completed")).result;
  expect(result).toMatchObject({ status: "pending", counts: { total: 1 } });
  expect(existsSync(path)).toBeTrue();
}, 20000);

test("CLI normalizes aliases and separators, rejects traversal and refuses user symlinks", async () => {
  await using w = await workspace();
  const path = w.file("data.txt", "source");
  const to = join(w.home, "archive.txt");
  const home =
    process.platform === "darwin" ? w.home.replace(/^\/private\/var\//, "/var/") : w.home;
  const create = (from: string, dest: string) =>
    w.exec(["--json", "changes", "plan", "--file", "-"], {
      operations: [{ type: "move", path: from, to: dest }],
    });
  const clean = await create(`${home}//./data.txt`, `${home}//archive.txt`);
  expect(clean.code).toBe(0);
  const set = JSON.parse(clean.output);
  expect(set.operations[0]).toMatchObject({ path, to, conflict: null });
  const indirect = join(w.home, "alias");
  symlinkSync(w.home, indirect);
  for (const dest of [
    join(indirect, "output.txt"),
    `${home}/../output.txt`,
    join(w.home, "workspace.sqlite3"),
  ]) {
    expect((await create(path, dest)).code).not.toBe(0);
  }
  expect(existsSync(to)).toBeFalse();
});

test("the CLI reports interruption, retains completed receipts, and requires a separate approval to continue", async () => {
  await using w = await workspace();
  const moves = ["red", "yellow", "green"].map((item) => ({
    type: "move",
    path: w.file(`${item}.txt`, item),
    to: join(w.home, `moved-${item}.txt`),
  }));
  const set = await rpc(w.home, { op: "changes", action: "plan", plan: { operations: moves } });
  const fault = (query: string) => {
    const db = new Database(join(w.home, "workspace.sqlite3"));
    try {
      db.run("PRAGMA busy_timeout=3000");
      db.run(query);
    } finally {
      db.close();
    }
  };
  fault(`CREATE TRIGGER stop_second_move BEFORE INSERT ON pending_moves
    WHEN (SELECT count(*) FROM file_moves) = 1 BEGIN SELECT RAISE(FAIL,'Simulated storage error'); END`);
  const attempt = await w.exec([
    "--json",
    "changes",
    "apply",
    set.id,
    "--version",
    "1",
    "--confirm",
  ]);
  const partial = JSON.parse(attempt.output);
  expect(partial).toMatchObject({ status: "interrupted", counts: { completed: 1 } });
  expect(attempt.code).toBe(3);
  expect(partial.exitCode).toBe(3);
  fault("DROP TRIGGER stop_second_move");
  await w.restart();
  expect((await w.run("changes", "show", set.id)).status).toBe("interrupted");
  expect(existsSync(moves[0].to)).toBeTrue();
  const rest = await w.run("changes", "remaining", set.id);
  expect(rest).toMatchObject({ remainingOf: set.id, status: "pending", counts: { total: 2 } });
  for (const row of moves.slice(1)) expect(existsSync(row.to)).toBeFalse();
  expect((await w.run("changes", "apply", rest.id, "--version", "1", "--confirm")).status).toBe(
    "completed",
  );
  for (const row of moves) expect(existsSync(row.to)).toBeTrue();
  expect((await w.run("changes", "remaining", set.id)).id).toBe(rest.id);
}, 15000);

test("48 proposed changes preserve drafts, links, history, pins and proposals through correction, skip, restart and undo", async () => {
  await using w = await workspace();
  const root = join(w.home, "Inbox");
  const folder = join(root, "Filed");
  mkdirSync(root);
  const items = Array.from({ length: 47 }, (_, i) => `Report ${i + 1}.md`);
  for (const name of items) w.file(`Inbox/${name}`, name);
  const first = join(root, items[0]);
  const taken = w.file("Inbox/Taken.md", "keep");
  const link = (await w.run("link", first)).appLink;
  const propose = () =>
    w.run("propose", first, "--changes", '[{"type":"appendText","value":" local"}]');
  await w.run("apply", (await propose()).id);
  const saved = await w.run("versions", "list", first);
  await w.run("versions", "pin", first, saved.versions.at(-1).id);
  const history = await w.run("versions", "list", first);
  const draft = await rpc(w.home, {
    op: "edit",
    path: first,
    revision: (await w.run("status", first)).revision,
    changes: [{ type: "appendText", value: " draft" }],
  });
  const pending = await propose();
  const g = await rpc(w.home, { op: "shareSave", root, client: "custom" });
  const client = connection(w.home, g.id);
  const ops: Data[] = [{ type: "mkdir", path: "Filed" }];
  for (const [i, path] of items.entries()) {
    const revision = (await client("status", { path })).revision;
    ops.push({ type: "move", path, revision, to: i === 4 ? "Taken.md" : `Filed/${path}` });
  }
  const set = await client("propose_changeset", { title: "Review reports", operations: ops });
  expect(set.counts).toMatchObject({ total: 48, conflicts: 1 });
  expect(existsSync(folder)).toBeFalse();
  await w.restart();
  const review = await w.run("changes", "show", set.id);
  review.operations[5].to = "Filed/Corrected.md";
  review.operations[47].selected = false;
  const revised = await w.exec(
    ["--json", "changes", "revise", set.id, "--version", "1", "--file", "-"],
    review,
  );
  expect(JSON.parse(revised.output)).toMatchObject({
    version: 2,
    counts: { selected: 47, skipped: 1, conflicts: 0 },
  });
  const result = await w.run("changes", "apply", set.id, "--version", "2", "--confirm");
  expect(result).toMatchObject({
    status: "completed",
    counts: { completed: 47, skipped: 1, reversible: 46 },
  });
  expect(readFileSync(taken, "utf8")).toBe("keep");
  expect(readFileSync(join(root, items[46]), "utf8")).toBe(items[46]);
  expect(readFileSync(join(folder, "Corrected.md"), "utf8")).toBe(items[4]);
  const check = async (file: string) => {
    expect((await w.run("link", "--resolve", link)).path).toBe(file);
    expect(await w.run("status", file)).toMatchObject({
      dirty: true,
      revision: draft.revision,
      conflict: false,
    });
    expect((await w.run("versions", "list", file)).versions).toEqual(history.versions);
    expect((await w.run("proposals", "show", pending.id))[0].path).toBe(file);
    expect((await w.run("inspect", file)).sections[0].text).toBe("Report 1.md local draft");
    expect(readFileSync(file, "utf8")).toBe(items[0]);
  };
  await check(join(folder, items[0]));
  const back = await w.run("changes", "undo", set.id);
  expect(back.counts).toMatchObject({ total: 46, conflicts: 0 });
  await w.run("changes", "apply", back.id, "--version", "1", "--confirm");
  await check(first);
  for (const path of items) expect(readFileSync(join(root, path), "utf8")).toBe(path);
  expect(existsSync(folder)).toBeTrue();
  expect((await client("get_changeset", { id: set.id })).status).toBe("undone");
}, 45000);

test("unavailable sources stay in the review but can never adopt a replacement", async () => {
  await using w = await workspace();
  const path = join(w.home, "missing.md");
  const other = w.file("live.md", "yes");
  const plan = {
    operations: [
      { type: "move", path, to: join(w.home, "next.md") },
      { type: "move", path: other, to: join(w.home, "new.md") },
    ],
  };
  const set = await rpc(w.home, { op: "changes", action: "plan", plan });
  expect(set.counts.conflicts).toBe(1);
  expect(set.operations[0].conflict).toContain("Source");
  w.file("missing.md", "unrelated");
  const refreshed = await w.run("changes", "show", set.id);
  expect(refreshed.counts.conflicts).toBe(1);
  const edit = { ...plan.operations[0], selected: false };
  const revised = await rpc(w.home, {
    op: "changes",
    action: "revise",
    id: set.id,
    version: 1,
    plan: { operations: [edit, plan.operations[1]] },
  });
  expect(revised.counts.selected).toBe(1);
  const result = await w.run("changes", "apply", set.id, "--version", "2", "--confirm");
  expect(result.counts.completed).toBe(1);
  expect(readFileSync(path, "utf8")).toBe("unrelated");
  expect(readFileSync(join(w.home, "new.md"), "utf8")).toBe("yes");
});

test("replacing a shared root leaves a review the local user can reject and invalidates the scoped link", async () => {
  await using w = await workspace();
  const root = join(w.home, "shared");
  mkdirSync(root);
  w.file("shared/data.txt", "first");
  const g = await rpc(w.home, { op: "shareSave", root, client: "custom" });
  const agent = connection(w.home, g.id);
  const { revision } = await agent("status", { path: "data.txt" });
  const set = await agent("propose_changeset", {
    title: "Review",
    operations: [{ type: "move", path: "data.txt", to: "new.txt", revision }],
  });
  expect((await agent("get_link", { kind: "changeset", id: set.id })).appLink).toBe(set.appLink);
  renameSync(root, join(w.home, "other"));
  mkdirSync(root);
  const path = w.file("shared/data.txt", "unrelated");
  await expect(agent("get_changeset", { id: set.id })).rejects.toThrow();
  await expect(rpc(w.home, { op: "resolveLink", url: set.appLink })).rejects.toThrow();
  const show = await w.run("changes", "show", set.id);
  expect(show.counts.conflicts).toBe(1);
  expect(show.operations[0].conflict).toContain("Shared folder");
  await expect(w.run("changes", "apply", set.id, "--version", "1", "--confirm")).rejects.toThrow();
  expect((await w.run("changes", "reject", set.id, "--version", "1")).status).toBe("rejected");
  expect(readFileSync(path, "utf8")).toBe("unrelated");
});

test("continuing a partially completed undo keeps the user's skipped selection and original receipts", async () => {
  await using w = await workspace();
  const moves = ["red", "yellow", "green"].map((item) => ({
    type: "move",
    path: w.file(`${item}.txt`, item),
    to: join(w.home, `moved-${item}.txt`),
  }));
  const set = await rpc(w.home, {
    op: "changes",
    action: "plan",
    plan: { title: "T".repeat(160), operations: moves },
  });
  const apply = (id: string) => w.run("changes", "apply", id, "--version", "1", "--confirm");
  await apply(set.id);
  const undo = await w.run("changes", "undo", set.id);
  undo.operations[2].selected = false;
  const revised = await w.exec(
    ["--json", "changes", "revise", undo.id, "--version", "1", "--file", "-"],
    undo,
  );
  expect(revised.code).toBe(0);
  const db = new Database(join(w.home, "workspace.sqlite3"));
  try {
    db.run(
      `CREATE TRIGGER stop_undo BEFORE INSERT ON pending_moves WHEN (SELECT count(*) FROM file_moves) = 4 BEGIN SELECT RAISE(FAIL,'Stop undo'); END`,
    );
    const interrupted = await w.exec([
      "--json",
      "changes",
      "apply",
      undo.id,
      "--version",
      "2",
      "--confirm",
    ]);
    expect(interrupted.code).toBe(3);
    expect(JSON.parse(interrupted.output)).toMatchObject({
      status: "interrupted",
      counts: { completed: 1, skipped: 1 },
    });
    db.run("DROP TRIGGER stop_undo");
  } finally {
    db.close();
  }
  const next = await w.run("changes", "remaining", undo.id);
  expect(next).toMatchObject({
    remainingOf: undo.id,
    undoOf: set.id,
    status: "pending",
    counts: { total: 1, selected: 1 },
  });
  expect(next.operations[0].to).toBe(moves[1].path);
  expect((await w.run("changes", "undo", set.id)).id).toBe(next.id);
  await apply(next.id);
  expect((await w.run("changes", "show", set.id)).counts).toMatchObject({
    undone: 2,
    reversible: 1,
  });
  expect(existsSync(moves[0].to)).toBeTrue();
  expect(existsSync(moves[1].path)).toBeTrue();
  expect(existsSync(moves[2].path)).toBeTrue();
});

test("preflight blocks swaps, duplicate sources, nested folder overflow and equivalent destination names", async () => {
  await using w = await workspace();
  const a = w.file("left.md", "left");
  const b = w.file("right.md", "right");
  const folder = join(w.home, "sorted");
  const mkdir = { type: "mkdir", path: folder };
  const move = (path: string, to: string) => ({ type: "move", path, to });
  const plan = (...operations: Data[]) =>
    rpc(w.home, { op: "changes", action: "preview", plan: { operations } });
  for (const ops of [
    [move(a, b), move(b, a)],
    [move(a, join(w.home, "one.md")), move(a, join(w.home, "two.md"))],
    [move(a, join(w.home, "target.md")), move(b, join(w.home, "target.md"))],
    [mkdir, mkdir],
  ])
    expect((await plan(...ops)).counts.conflicts).toBe(2);
  if (process.platform === "darwin") {
    expect(
      (await plan(mkdir, move(a, join(folder, "Été.md")), move(b, join(folder, "e\u0301té.MD"))))
        .counts.conflicts,
    ).toBe(2);
  }
  expect((await plan(move(a, join(w.home, "changed.txt")))).counts.conflicts).toBe(1);
  const deep = join(w.home, ...Array.from({ length: 101 }, () => "f"));
  await expect(plan({ type: "mkdir", path: deep })).rejects.toThrow("100 folders");
  expect(existsSync(folder)).toBeFalse();
  expect(await w.run("changes", "list")).toHaveLength(0);
  expect(readFileSync(a, "utf8")).toBe("left");
  expect(readFileSync(b, "utf8")).toBe("right");
});
