import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rpc } from "./bridge";
import { cli, workspace } from "./service";

type Data = Record<string, unknown>;
const connection =
  (home: string, id: string) =>
  (name: string, args: Data = {}) =>
    rpc(home, { op: "shareCall", id, tool: `rowbin_${name}`, arguments: args });

test("CLI, desktop and MCP organize the same working copy without losing drafts or identity", async () => {
  await using w = await workspace();
  const path = w.file("draft.md", "on disk");
  const to = join(w.home, "group", "moved.md");
  const copy = join(w.home, "copy.md");
  const g = await rpc(w.home, {
    op: "shareSave",
    root: w.home,
    client: "custom",
    policy: { move: "allow" },
  });
  const req = connection(w.home, g.id);
  const original = await w.run("status", path);
  expect(original.fileId).toBeString();
  expect((await req("status", { path: "draft.md" })).revision).toBe(original.revision);
  const { revision } = await rpc(w.home, {
    op: "edit",
    path,
    revision: original.revision,
    changes: [{ type: "appendText", value: " + draft" }],
  });
  await w.run("mkdir", join(w.home, "group"));
  await expect(w.run("move", path, "--to", to, "--revision", original.revision)).rejects.toThrow(
    "Conflict",
  );
  await w.run("duplicate", path, "--to", copy);
  expect(readFileSync(copy, "utf8")).toBe("on disk + draft");
  expect((await w.run("status", copy)).fileId).not.toBe(original.fileId);
  expect((await w.run("status", path)).dirty).toBe(true);
  await rpc(w.home, { op: "move", path, to, revision });
  expect(existsSync(path)).toBe(false);
  expect(readFileSync(to, "utf8")).toBe("on disk");
  await w.restart();
  expect(await w.run("status", to)).toMatchObject({
    fileId: original.fileId,
    dirty: true,
    revision,
  });
  expect((await req("status", { path: "group/moved.md" })).path).toBe("group/moved.md");
  await expect(w.run("trash", to, "--confirm")).rejects.toThrow("working copy");
  expect(existsSync(to)).toBe(true);
}, 20000);

test("non-document files stay metadata-only and require an explicit per-connection opt-in", async () => {
  await using w = await workspace();
  const root = join(w.home, "shared");
  mkdirSync(root);
  const path = join(root, "archive.zip");
  const data = Buffer.from([0, 255, 23, 41, 0]);
  writeFileSync(path, data);
  w.file("shared/readme.md", "ok");
  w.file("shared/.private", "hidden");
  const g = await rpc(w.home, {
    op: "shareSave",
    root,
    client: "custom",
    policy: { move: "allow", export: "allow", edit: "allow", create: "allow" },
  });
  const req = connection(w.home, g.id);
  const initial = await w.run("list", root);
  expect(initial.map((entry: Data) => entry.name)).toEqual(["archive.zip", "readme.md"]);
  expect((await w.run("list", root, "--supported-only")).map((entry: Data) => entry.name)).toEqual([
    "readme.md",
  ]);
  expect((await req("list")).map((entry: Data) => entry.name)).toEqual(["readme.md"]);
  const status = await w.run("status", path);
  expect(status).toMatchObject({ kind: "other", size: data.length, supported: false });
  expect(status.data).toBeUndefined();
  const args = { path: "archive.zip", revision: status.revision, to: "new.zip" };
  await expect(req("status", { path: args.path })).rejects.toThrow();
  await expect(req("move", args)).rejects.toThrow();
  const next = await rpc(w.home, { ...g, op: "shareSave", otherFiles: true });
  expect(next.otherFiles).toBe(true);
  expect((await req("list")).map((entry: Data) => entry.name)).toEqual([
    "archive.zip",
    "readme.md",
  ]);
  const meta = await req("status", { path: args.path });
  expect(meta).toMatchObject({ kind: "other", path: args.path, revision: args.revision });
  expect(JSON.stringify(meta)).not.toContain(w.home);
  await expect(req("inspect", { path: args.path })).rejects.toThrow();
  await expect(req("create", { path: "payload.zip", text: "not a document" })).rejects.toThrow();
  await expect(req("move", { ...args, to: "../leak.zip" })).rejects.toThrow();
  await expect(req("move", { ...args, to: "readable.txt" })).rejects.toThrow();
  await expect(req("status", { path: ".private" })).rejects.toThrow();
  await req("duplicate", { ...args, to: "copy.zip" });
  expect(readFileSync(join(root, "copy.zip"))).toEqual(data);
  const cursor = (await rpc(w.home, { op: "inbox" })).fileCursor;
  const moved = await req("move", args);
  const changes = (await rpc(w.home, { op: "inbox", afterFile: cursor })).changes;
  expect(changes[0]).toMatchObject({
    action: "move",
    fileId: meta.fileId,
    revision: moved.revision,
  });
  expect(readFileSync(join(root, args.to))).toEqual(data);
  expect((await w.run("status", join(root, args.to))).fileId).toBe(status.fileId);
  await rpc(w.home, { ...next, op: "shareSave", otherFiles: false });
  await expect(req("status", { path: args.to })).rejects.toThrow();
}, 20000);

test("pending operations revalidate the source, destination and grant before publication", async () => {
  await using w = await workspace();
  const root = join(w.home, "shared");
  mkdirSync(root);
  const path = w.file("shared/notes.txt", "before");
  const g = await rpc(w.home, { op: "shareSave", root, client: "custom" });
  const req = connection(w.home, g.id);
  const pending = async (to: string) => {
    const { revision } = await w.run("status", path);
    const op = await req("move", { path: "notes.txt", revision, to });
    const job = await w.status(op.id, "waiting");
    return async () => {
      await w.run("approve", op.id, job.events.find((e: Data) => e.type === "approval").id);
      await w.status(op.id, "failed");
    };
  };
  const stale = await pending("moved.txt");
  writeFileSync(path, "after");
  await stale();
  expect(existsSync(join(root, "moved.txt"))).toBe(false);
  const collision = await pending("taken.txt");
  const taken = w.file("shared/taken.txt", "keep me");
  await collision();
  expect(readFileSync(taken, "utf8")).toBe("keep me");
  const sub = join(root, "sub");
  mkdirSync(sub);
  const redirected = await pending("sub/new.txt");
  const { rmdirSync } = await import("node:fs");
  rmdirSync(sub);
  symlinkSync(w.home, sub);
  await redirected();
  expect(existsSync(join(w.home, "new.txt"))).toBe(false);
  const reuse = await pending("unintended.txt");
  const elsewhere = join(root, "elsewhere.txt");
  await w.run("move", path, "--to", elsewhere);
  writeFileSync(path, "after");
  await reuse();
  expect(readFileSync(path, "utf8")).toBe("after");
  expect(existsSync(join(root, "unintended.txt"))).toBe(false);
  const revoke = await req("move", {
    path: "notes.txt",
    revision: (await w.run("status", path)).revision,
    to: "moved.txt",
  });
  await w.status(revoke.id, "waiting");
  await rpc(w.home, { ...g, op: "shareSave", policy: { ...g.policy, move: "deny" } });
  await w.status(revoke.id, "cancelled");
  expect(readFileSync(path, "utf8")).toBe("after");
}, 30000);

test("simultaneous duplicates never overwrite, follow a link, or accept stale revisions", async () => {
  await using w = await workspace();
  const path = w.file("raw.bin", "old");
  const alias = join(w.home, "alias.bin");
  symlinkSync(path, alias);
  const to = join(w.home, "out.bin");
  const { revision } = await w.run("status", path);
  writeFileSync(path, "new");
  await expect(w.run("duplicate", path, "--to", to, "--revision", revision)).rejects.toThrow(
    "Conflict",
  );
  await expect(w.run("move", alias, "--to", to)).rejects.toThrow();
  const results = await Promise.all([
    w.exec(["duplicate", path, "--to", to]),
    w.exec(["duplicate", path, "--to", to]),
  ]);
  expect(results.filter((r) => r.code === 0)).toHaveLength(1);
  expect(readFileSync(to, "utf8")).toBe("new");
  expect((await w.exec(["trash", path])).code).not.toBe(0);
  expect(existsSync(path)).toBe(true);
}, 20000);

test("external project links are local only, survive Rowbin moves and unlink without touching originals", async () => {
  await using w = await workspace();
  const root = join(w.home, "work");
  mkdirSync(root);
  const source = w.file("personal.md", "Private note");
  const { id: project } = await w.run("project", "create", "Work", "--root", root, "--wait");
  const grant = await rpc(w.home, { op: "shareSave", client: "custom", root, projects: [project] });
  const req = connection(w.home, grant.id);
  const cursor = (await rpc(w.home, { op: "inbox" })).fileCursor;
  const link = await w.run("project", "add", project, source);
  expect(link).toMatchObject({ path: source, linked: true });
  expect(existsSync(join(root, "personal.md"))).toBe(false);
  expect(await req("list")).toEqual([]);
  expect(JSON.stringify(await req("project", { project }))).not.toContain("personal");
  expect((await w.run("project", "index", project, "--wait")).files).toBe(0);
  await expect(
    rpc(w.home, {
      op: "project",
      action: "references",
      project,
      origin: root,
      projectGrant: project,
    }),
  ).rejects.toThrow();
  await expect(req("inspect", { path: "../personal.md" })).rejects.toThrow();
  const moved = join(w.home, "renamed.md");
  await w.run("rename", source, "--to", moved);
  await w.restart();
  const links = await w.run("project", "links", project);
  expect(links).toHaveLength(1);
  expect(links[0]).toMatchObject({ fileId: link.fileId, path: moved });
  await w.run("project", "unlink", project, link.fileId);
  expect(await w.run("project", "links", project)).toEqual([]);
  expect(readFileSync(moved, "utf8")).toBe("Private note");
  const changes = (await rpc(w.home, { op: "inbox", afterFile: cursor })).changes;
  expect(changes.filter((v: Data) => v.fileId === link.fileId).map((v: Data) => v.action)).toEqual([
    "link",
    "move",
    "unlink",
  ]);
  expect((await rpc(w.home, { op: "shareList" })).items[0].version).toBe(grant.version);
}, 20000);

test("copy on add honors explicit destinations, exclusions, conflicts and multi-folder choice", async () => {
  await using w = await workspace();
  const roots = ["one", "two"].map((name) => join(w.home, name));
  for (const dir of roots) mkdirSync(dir);
  const source = w.file("data.txt", "alpha");
  const { id: project } = await w.run(
    "project",
    "create",
    "Work",
    "--root",
    roots[0],
    "--root",
    roots[1],
    "--exclude",
    "hidden.txt",
    "--wait",
  );
  await rpc(w.home, { op: "setSettings", name: "copyOnAdd", value: true });
  expect((await w.run("settings")).copyOnAdd).toBe(true);
  await expect(w.run("project", "add", project, source)).rejects.toThrow("Choose");
  await expect(w.run("project", "add", project, source, "--copy-to", w.home)).rejects.toThrow();
  await expect(
    w.run("project", "add", project, w.file("hidden.txt", "ignore"), "--copy-to", roots[1]),
  ).rejects.toThrow();
  await w.run("project", "add", project, source, "--copy-to", roots[1]);
  const copy = join(roots[1], "data.txt");
  expect(readFileSync(copy, "utf8")).toBe("alpha");
  writeFileSync(source, "beta");
  await expect(w.run("project", "add", project, source, "--copy-to", roots[1])).rejects.toThrow(
    "exists",
  );
  expect(readFileSync(copy, "utf8")).toBe("alpha");
  const raw = w.file("photo.jpg", "binary");
  const link = await w.run("project", "add", project, raw, "--link");
  expect(link.linked).toBe(true);
  await rpc(w.home, {
    op: "project",
    project,
    action: "addFile",
    path: raw,
    copyTo: roots[0],
    replaceLink: link.fileId,
  });
  expect(readFileSync(join(roots[0], "photo.jpg"), "utf8")).toBe("binary");
  expect(await w.run("project", "links", project)).toEqual([]);
  expect((await w.run("project", "index", project, "--wait")).files).toBe(1);
}, 20000);

test("a grant over the profile folder cannot list or manage internal files", async () => {
  await using w = await workspace();
  const visible = w.file("real.zip", "ok");
  const internal = [
    "service.lock",
    "workspace.sqlite3",
    "workspace.sqlite3-wal",
    "models.dev.json",
    "tessdata",
  ];
  w.file("models.dev.json", "private");
  mkdirSync(join(w.home, "tessdata"));
  const g = await rpc(w.home, {
    op: "shareSave",
    root: w.home,
    client: "custom",
    otherFiles: true,
  });
  const request = connection(w.home, g.id);
  const entries = await request("list");
  expect(entries.map((e: Data) => e.path)).toEqual(["real.zip"]);
  for (const name of internal) {
    await expect(request("status", { path: name })).rejects.toThrow();
  }
  const { revision } = await w.run("status", visible);
  const task = await rpc(w.home, {
    op: "shareTask",
    id: g.id,
    version: g.version,
    action: "organize",
    sources: [{ path: visible, revision }],
  });
  expect(task.sources).toEqual([{ path: "real.zip", revision, supported: false }]);
  expect(JSON.stringify(task)).not.toContain(w.home);
  const disabled = await rpc(w.home, { ...g, op: "shareSave", otherFiles: false });
  await expect(
    rpc(w.home, {
      op: "shareTask",
      id: g.id,
      version: disabled.version,
      action: "organize",
      sources: [{ path: visible, revision }],
    }),
  ).rejects.toThrow();
});

test("denied types and malformed file arguments cannot enqueue an approval", async () => {
  await using w = await workspace();
  const raw = w.file("opaque.zip", "metadata");
  const g = await rpc(w.home, { op: "shareSave", root: w.home, client: "custom" });
  const request = connection(w.home, g.id);
  const { revision } = await w.run("status", raw);
  await expect(
    request("move", { path: "opaque.zip", revision, to: "other.zip" }),
  ).rejects.toThrow();
  await expect(request("create", { path: "other.txt", text: 42 })).rejects.toThrow();
  await expect(request("create", { path: "other.bin" })).rejects.toThrow();
  await expect(request("list", { path: 4 })).rejects.toThrow();
  await expect(request("mkdir", { path: ".hidden" })).rejects.toThrow();
  expect(await w.run("jobs")).toEqual([]);
});

test("read-only datasets and PDFs can be organized without an editing permission", async () => {
  await using w = await workspace();
  const { copyFileSync } = await import("node:fs");
  const g = await rpc(w.home, {
    op: "shareSave",
    root: w.home,
    client: "custom",
    policy: { move: "allow", edit: "deny", create: "allow", export: "allow" },
  });
  const req = connection(w.home, g.id);
  for (const path of ["reader.pdf", "Orders.parquet"]) {
    const source = join(w.home, path);
    copyFileSync(join(import.meta.dir, "fixtures", path), source);
    const info = await req("status", { path });
    expect(info.revision).toBeString();
    const copy = await req("duplicate", { path, revision: info.revision, to: `other-${path}` });
    expect(copy.revision).toBe(info.revision);
    expect(readFileSync(join(w.home, copy.path))).toEqual(readFileSync(source));
    const moved = await req("move", { path, revision: info.revision, to: `renamed-${path}` });
    expect(moved.fileId).toBe(info.fileId);
    expect(moved.from).toBe(path);
    expect(JSON.stringify(moved)).not.toContain(w.home);
    await expect(
      req("edit", { path: moved.path, revision: info.revision, changes: [] }),
    ).rejects.toThrow();
  }
}, 20000);

test("open tabs can restore a moved file by stable id, even after the old path is reused", async () => {
  await using w = await workspace();
  const path = w.file("note.md", "original");
  const to = join(w.home, "renamed.md");
  const { fileId } = await rpc(w.home, { op: "open", path });
  expect(fileId).toBeString();
  await w.run("move", path, "--to", to);
  writeFileSync(path, "different");
  await w.restart();
  const restored = await rpc(w.home, { op: "open", path, fileId });
  expect(restored.path).toBe(to);
  expect(Buffer.from(restored.data, "base64").toString()).toBe("original");
  expect((await rpc(w.home, { op: "open", path })).fileId).not.toBe(fileId);
  await expect(rpc(w.home, { op: "open", path, fileId, root: w.home })).rejects.toThrow();
});

test("review rechecks the proposal owner and original document after an approval delay", async () => {
  await using w = await workspace();
  const path = w.file("notes.md", "before");
  const g = await rpc(w.home, { op: "shareSave", root: w.home, client: "custom" });
  const req = connection(w.home, g.id);
  const { revision } = await req("status", { path: "notes.md" });
  const proposal = await req("propose", {
    path: "notes.md",
    revision,
    changes: [{ type: "appendText", value: " draft" }],
  });
  const action = await req("apply", { path: "notes.md", revision, id: proposal.id });
  const waiting = await w.status(action.id, "waiting");
  const dest = join(w.home, "renamed.md");
  await w.run("move", path, "--to", dest);
  writeFileSync(path, "before");
  await w.run("approve", action.id, waiting.events.find((e: Data) => e.type === "approval").id);
  await w.status(action.id, "failed");
  expect((await req("proposals"))[0]).toMatchObject({
    path: "renamed.md",
    id: proposal.id,
    status: "pending",
  });
  expect((await w.run("status", dest)).localVersion).toBeNull();
  expect((await w.run("status", path)).localVersion).toBeNull();
  const next = await req("apply", { path: "renamed.md", revision, id: proposal.id });
  const retry = await w.status(next.id, "waiting");
  await w.run("approve", next.id, retry.events.find((e: Data) => e.type === "approval").id);
  await w.status(next.id, "completed");
  expect((await w.run("status", dest)).localVersion).toBeString();
  expect(readFileSync(dest, "utf8")).toBe("before");
}, 20000);

test("an old editor or management dialog cannot overwrite a reused path", async () => {
  await using w = await workspace();
  const path = w.file("old.txt", "same");
  const { revision, fileId } = await rpc(w.home, { op: "open", path });
  const cursor = await rpc(w.home, { op: "inbox" });
  const moved = join(w.home, "moved.txt");
  await w.run("move", path, "--to", moved);
  writeFileSync(path, "same");
  const request = { path, revision, fileId };
  await expect(
    rpc(w.home, {
      ...request,
      op: "draft",
      base: revision,
      data: Buffer.from("other").toString("base64"),
    }),
  ).rejects.toThrow("Conflict");
  await expect(
    rpc(w.home, { ...request, op: "move", to: join(w.home, "unwanted.txt") }),
  ).rejects.toThrow("Conflict");
  await expect(rpc(w.home, { ...request, op: "save" })).rejects.toThrow("Conflict");
  const { moves } = await rpc(w.home, { op: "inbox", afterMove: cursor.moveCursor });
  expect(moves).toMatchObject([{ from: path, to: moved, fileId, revision }]);
  expect((await w.run("status", moved)).dirty).toBe(false);
  expect((await w.run("status", path)).dirty).toBe(false);
  expect(readFileSync(path, "utf8")).toBe("same");
});

test("real stdio agents discover the scoped file tools and never widen a fixed root", async () => {
  await using w = await workspace();
  const root = join(w.home, "work");
  mkdirSync(root);
  const note = w.file("work/note.md", "hello");
  const source = w.file("work/picture.png", "opaque");
  const g = await rpc(w.home, {
    op: "shareSave",
    root,
    client: "custom",
    otherFiles: true,
    policy: { create: "allow", move: "allow", trash: "deny" },
  });
  const server = (name: string, ...args: string[]) => ({
    name,
    command: cli,
    enabled: true,
    args: ["mcp", "serve", ...args],
  });
  await w.configure("servers", [server("fixed", "--root", root), server("grant", "--share", g.id)]);
  const tools = async (name: string) => JSON.stringify(await w.run("mcp", "tools", name));
  const fixed = await tools("fixed");
  expect(fixed).toContain("rowbin_status");
  expect(fixed).not.toContain("rowbin_move");
  const grant = await tools("grant");
  for (const name of [
    "rowbin_move",
    "rowbin_mkdir",
    "rowbin_duplicate",
    "rowbin_list",
    "rowbin_status",
  ])
    expect(grant).toContain(name);
  expect(grant).not.toContain("rowbin_trash");
  const call = async (name: string, tool: string, args: Data, expectStatus = "completed") => {
    const job = await w.run(
      "mcp",
      "call",
      name,
      `rowbin_${tool}`,
      "--arguments",
      JSON.stringify(args),
    );
    await w.run("approve", job.id, job.approval.id);
    return (await w.status(job.id, expectStatus)).result;
  };
  const list = await call("fixed", "list", {});
  expect(list.items.map((v: Data) => v.name)).toEqual(["note.md"]);
  expect(list.items[0].path).toBe("note.md");
  const info = await call("fixed", "status", { path: list.items[0].path });
  expect(info.path).toBe("note.md");
  expect(info.revision).toBe((await w.run("status", note)).revision);
  await call("fixed", "status", { path: "picture.png" }, "failed");
  const meta = await call("grant", "status", { path: "picture.png" });
  expect(meta).toMatchObject({ path: "picture.png", supported: false });
  await call("grant", "mkdir", { path: "inbox" });
  const result = await call("grant", "move", {
    path: "picture.png",
    revision: meta.revision,
    to: "inbox/picture.png",
  });
  expect(result.path).toBe("inbox/picture.png");
  expect(existsSync(source)).toBe(false);
  expect(readFileSync(join(root, result.path), "utf8")).toBe("opaque");
  await rpc(w.home, { op: "shareRemove", id: g.id });
  await expect(tools("grant")).rejects.toThrow();
}, 45000);

test("access is checked before asking for stale moves, occupied destinations or unsupported edits", async () => {
  await using w = await workspace();
  const root = join(w.home, "work");
  mkdirSync(root);
  const a = w.file("work/a.md", "first");
  w.file("work/other.md", "second");
  w.file("work/.private.md", "private");
  w.file("work/file.bin", "binary");
  const grant = await rpc(w.home, { op: "shareSave", root, client: "custom", otherFiles: true });
  const call = connection(w.home, grant.id);
  const { revision } = await call("status", { path: "a.md" });
  await expect(call("move", { path: "a.md", revision: "stale", to: "b.md" })).rejects.toThrow(
    "Conflict",
  );
  await expect(call("duplicate", { path: "a.md", revision, to: "other.md" })).rejects.toThrow(
    "exists",
  );
  await expect(call("create", { path: "a.md" })).rejects.toThrow("exists");
  await expect(call("inspect", { path: ".private.md" })).rejects.toThrow();
  const binary = await call("status", { path: "file.bin" });
  await expect(
    call("edit", {
      path: "file.bin",
      revision: binary.revision,
      changes: [{ type: "appendText", value: "!" }],
    }),
  ).rejects.toThrow();
  const edited = await rpc(w.home, {
    op: "edit",
    path: a,
    revision,
    changes: [{ type: "appendText", value: "!" }],
  });
  await expect(call("trash", { path: "a.md", revision: edited.revision })).rejects.toThrow(
    "working copy",
  );
  expect(await w.run("jobs")).toEqual([]);
  expect(readFileSync(a, "utf8")).toBe("first");
});
