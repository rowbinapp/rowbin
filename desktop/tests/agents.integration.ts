import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rpc } from "./bridge";
import { workspace } from "./service";

test("Cursor uses its user configuration and preserves other servers on removal", async () => {
  await using w = await workspace();
  const bin = join(w.home, ".local/bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync("/usr/bin/false", join(bin, "cursor"));
  mkdirSync(join(w.home, ".cursor"));
  const path = join(w.home, ".cursor/mcp.json");
  const initial = { preferences: { x: 3 }, mcpServers: { other: { url: "https://example.org" } } };
  writeFileSync(path, JSON.stringify(initial));
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  const clients = await rpc(w.home, { op: "shareClients" });
  expect(clients.find((c: { id: string }) => c.id === "cursor").automatic).toBe(true);
  const { registered, share } = await rpc(w.home, {
    op: "shareConnect",
    client: "cursor",
    root: w.home,
  });
  expect(registered).toBe(true);
  expect(read()).toEqual({
    ...initial,
    mcpServers: { ...initial.mcpServers, [share.name]: share.config },
  });
  expect((await rpc(w.home, { op: "shareRemove", id: share.id })).removed).toBe(true);
  expect(read()).toEqual(initial);
}, 15000);

test("discover clients without launching them, preserve Desktop settings and refuse duplicates and changed entries", async () => {
  await using w = await workspace();
  const base = join(w.home, "Library/Application Support/Claude");
  mkdirSync(base, { recursive: true });
  const path = join(base, "claude_desktop_config.json");
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  const initial = { appearance: "dark", mcpServers: { local: { command: "/usr/bin/true" } } };
  writeFileSync(path, JSON.stringify(initial));
  const client = "claude-desktop";
  const connect = () => rpc(w.home, { op: "shareConnect", root: w.home, client });
  expect(
    (await rpc(w.home, { op: "shareClients" })).some((c: { id: string }) => c.id === client),
  ).toBe(true);
  expect(read()).toEqual(initial);
  const { share, registered } = await connect();
  expect(registered).toBe(true);
  expect(read()).toMatchObject(initial);
  expect(read().mcpServers[share.name]).toEqual(share.config);
  expect(share.config.args).toContain(`ROWBIN_HOME=${w.home}`);
  await expect(connect()).rejects.toThrow("Already shared");
  const conflicting = read();
  conflicting.mcpServers[share.name].args = ["changed"];
  writeFileSync(path, JSON.stringify(conflicting));
  await expect(rpc(w.home, { op: "shareInstall", id: share.id })).rejects.toThrow("matching");
  expect((await rpc(w.home, { op: "shareRemove", id: share.id })).removed).toBe(false);
  expect(read()).toEqual(conflicting);
  writeFileSync(path, "{broken");
  await expect(connect()).rejects.toThrow("manual setup");
  expect(readFileSync(path, "utf8")).toBe("{broken");
  expect((await rpc(w.home, { op: "shareList" })).items).toHaveLength(0);
  writeFileSync(path, JSON.stringify(initial));
  const second = await connect();
  expect((await rpc(w.home, { op: "shareRemove", id: second.share.id })).removed).toBe(true);
  expect(read()).toEqual(initial);
}, 15000);

test("a missing client leaves no grant and can be set up manually", async () => {
  await using w = await workspace();
  const exe = join(w.home, "claude");
  symlinkSync("/usr/bin/false", exe);
  await w.run("providers", "set", "claude", "--command", exe);
  unlinkSync(exe);
  const agents = await rpc(w.home, { op: "shareClients" });
  expect(agents.find((a: { id: string }) => a.id === "claude").automatic).toBe(false);
  const setup = { op: "shareConnect", client: "claude", root: w.home };
  await expect(rpc(w.home, setup)).rejects.toThrow("executable unavailable");
  expect((await rpc(w.home, { op: "shareList" })).items).toHaveLength(0);
  const { registered, share, tools } = await rpc(w.home, { ...setup, manual: true });
  expect(registered).toBe(false);
  expect(tools).toBeGreaterThan(0);
  expect(share.manual).toBe(true);
  expect(share.config.args).toContain(share.id);
}, 15000);

test("project sharing is explicit, versioned, limited to contained sources and defers during approvals", async () => {
  await using w = await workspace();
  const root = join(w.home, "Docs");
  const other = join(w.home, "Docs2");
  mkdirSync(root);
  mkdirSync(other);
  const { share: g, registered } = await rpc(w.home, {
    op: "shareConnect",
    client: "vscode",
    root,
  });
  expect(registered).toBe(false);
  expect(await rpc(w.home, { op: "shareCandidates", roots: [root, other] })).toEqual([]);
  expect((await rpc(w.home, { op: "shareCandidates", roots: [root] }))[0].id).toBe(g.id);
  const create = (roots: string[]) =>
    rpc(w.home, { op: "project", action: "create", name: "Files", roots });
  const ok = await create([root]);
  const outside = await create([root, other]);
  const add = (project: string) =>
    rpc(w.home, { op: "shareAddProject", id: g.id, version: g.version, project });
  await expect(add(outside.id)).rejects.toThrow("outside");
  const { id } = await rpc(w.home, {
    op: "shareCall",
    id: g.id,
    tool: "rowbin_create",
    arguments: { path: "New.txt", text: "example" },
  });
  await w.status(id, "waiting");
  await expect(add(ok.id)).rejects.toThrow("pending");
  expect((await w.run("job", id)).status).toBe("waiting");
  await rpc(w.home, { op: "cancel", id });
  await w.status(id, "cancelled");
  writeFileSync(join(root, "Expenses.csv"), "Team,Cost\nEast,13\nEast,18\n");
  const draft = await rpc(w.home, {
    op: "shareCall",
    id: g.id,
    tool: "rowbin_create_chart",
    arguments: {
      source: { path: "Expenses.csv", range: "A1:B3" },
      spec: { title: "Spend", type: "column", x: "Team", y: ["Cost"], aggregation: "sum" },
    },
  });
  expect(draft.status).toBe("draft");
  await expect(add(ok.id)).rejects.toThrow("chart reviews");
  await rpc(w.home, { op: "chart", action: "accept", id: draft.id, version: draft.version });
  await add(ok.id);
  await expect(add(ok.id)).rejects.toThrow("changed");
  const current = (await rpc(w.home, { op: "shareList" })).items[0];
  expect(current.projects).toEqual([ok.id]);
  expect(current.policy).toEqual(g.policy);
  expect(
    (await rpc(w.home, { op: "shareCatalog", id: g.id })).some(
      (t: { name: string }) => t.name === "rowbin_project",
    ),
  ).toBe(true);
}, 20000);

for (const [client, cmd] of Object.entries({
  codex: "codex",
  claude: "claude",
  grok: "grok",
  antigravity: "agy",
  opencode: "opencode",
  pi: "pi",
})) {
  test.skipIf(process.env.ROWBIN_CLIENT_TEST !== "1")(
    `guided isolated setup in ${client}`,
    async () => {
      await using w = await workspace();
      const exe = Bun.which(cmd);
      if (!exe) throw Error(`Install ${cmd}`);
      const bin = join(w.home, ".local/bin");
      mkdirSync(bin, { recursive: true });
      symlinkSync(exe, join(bin, cmd));
      const info = await rpc(w.home, { op: "shareClients" });
      expect(info.find((s: { id: string }) => s.id === client).automatic).toBe(true);
      const { share, registered, tools } = await rpc(w.home, {
        op: "shareConnect",
        client,
        root: w.home,
      });
      expect(registered).toBe(true);
      expect(tools).toBeGreaterThan(10);
      expect((await rpc(w.home, { op: "shareVerify", id: share.id })).registered).toBe(true);
      expect((await rpc(w.home, { op: "shareRemove", id: share.id })).removed).toBe(true);
      const install = () => w.run("mcp", "install", client, "--folder", w.home, "--yes");
      const first = await install();
      expect(first).toMatchObject({ status: "installed", verified: true, registered: true });
      expect(await install()).toMatchObject({ status: "reused", name: first.name });
      expect(await w.run("mcp", "verify", client)).toMatchObject({
        verified: true,
        name: first.name,
      });
      expect(await w.run("mcp", "uninstall", client, "--yes")).toMatchObject({
        revoked: true,
        removed: true,
      });
      expect(await w.run("mcp", "connections")).toEqual([]);
    },
    90000,
  );
}
