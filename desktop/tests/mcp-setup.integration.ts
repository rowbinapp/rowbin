import { expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { rpc } from "./bridge";
import { cli, until, workspace } from "./service";

function cursor(home: string) {
  const bin = join(home, ".local/bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync("/usr/bin/false", join(bin, "cursor"));
  return join(home, ".cursor/mcp.json");
}

test("discover automatic and manual clients without launching or registering them", async () => {
  await using w = await workspace();
  const config = cursor(w.home);
  const clients = await w.run("mcp", "clients");
  expect(clients).toContainEqual(expect.objectContaining({ id: "cursor", automatic: true }));
  expect(clients).toContainEqual(expect.objectContaining({ id: "vscode", automatic: false }));
  const text = await w.exec(["mcp", "clients"]);
  expect(text.output).toContain("Claude Code");
  expect(text.output).toContain("Cursor");
  expect(existsSync(config)).toBe(false);
  expect((await rpc(w.home, { op: "shareList" })).items).toHaveLength(0);
});

test("preview shows the canonical folder, client and access without creating a grant", async () => {
  await using w = await workspace();
  const config = cursor(w.home);
  const folder = join(w.home, "Sales files");
  mkdirSync(folder);
  const alias = join(w.home, "alias");
  symlinkSync(folder, alias);
  const preview = await w.run("mcp", "install", "cursor", "--folder", alias, "--print");
  expect(preview).toMatchObject({
    status: "preview",
    client: "cursor",
    folder,
    scope: "user",
    manual: false,
    existing: false,
    policy: { read: "allow", edit: "ask", export: "ask", commands: "deny", servers: "deny" },
    projects: 0,
    otherFiles: false,
  });
  expect(JSON.stringify(preview)).not.toContain("--share");
  const generic = await w.exec(["mcp", "install", "cursor", "--print"]);
  expect(generic.code).toBe(0);
  expect(generic.output).toContain("--folder");
  expect(generic.output).toContain("Cursor");
  expect(generic.output).toContain("Ask");
  expect(generic.output).toContain("Block");
  expect(generic.output.split("\n").every((line) => line.length <= 80)).toBe(true);
  const odd = join(w.home, "Reports\nHidden\x1b[2J");
  mkdirSync(odd);
  const display = await w.exec(["mcp", "install", "cursor", "--folder", odd, "--print"]);
  expect(display.code).toBe(0);
  expect(display.output).not.toContain("Reports\n");
  expect(display.output).not.toContain("\x1b");
  for (const root of ["/", join(w.home, "missing"), w.file("file.md", "")]) {
    await expect(w.run("mcp", "install", "cursor", "--folder", root, "--print")).rejects.toThrow();
  }
  await expect(w.run("mcp", "install", "unknown", "--print")).rejects.toThrow("mcp clients");
  expect(existsSync(config)).toBe(false);
  expect((await rpc(w.home, { op: "shareList" })).items).toHaveLength(0);
}, 15000);

test("install requires explicit consent and registers a scoped, desktop-managed connection", async () => {
  await using w = await workspace();
  const config = cursor(w.home);
  const folder = join(w.home, "Sample folder");
  mkdirSync(folder);
  const args = ["mcp", "install", "cursor"];
  await expect(w.run(...args, "--yes")).rejects.toThrow("--folder");
  await expect(w.run(...args, "--folder", folder)).rejects.toThrow("--yes");
  expect((await w.exec([...args, "--folder", folder], "yes")).code).not.toBe(0);
  expect((await w.exec([...args, "--stream", "--folder", folder, "--yes"])).code).not.toBe(0);
  expect((await rpc(w.home, { op: "shareList" })).items).toHaveLength(0);
  expect(existsSync(config)).toBe(false);
  const result = await w.run(...args, "--folder", folder, "--yes");
  expect(result).toMatchObject({
    status: "installed",
    registered: true,
    verified: true,
    client: "cursor",
    folder,
  });
  expect(result.tools).toBeGreaterThan(0);
  const { items, defaults } = await rpc(w.home, { op: "shareList" });
  expect(items).toHaveLength(1);
  const [grant] = items;
  expect(grant).toMatchObject({
    client: "cursor",
    root: folder,
    policy: defaults,
    name: result.name,
    projects: [],
    otherFiles: false,
    selected: {},
  });
  expect(JSON.stringify(result)).not.toContain(grant.id);
  const entry = JSON.parse(readFileSync(config, "utf8")).mcpServers[result.name];
  expect(entry).toEqual(grant.config);
  expect(entry.args.slice(-4)).toEqual(["mcp", "serve", "--share", grant.id]);
}, 15000);

test("the interactive command reviews one folder and defaults to cancel", async () => {
  await using w = await workspace();
  const config = cursor(w.home);
  const folder = join(w.home, "Sales reports");
  mkdirSync(folder);
  for (const choice of ["cancel", "replace", "confirm"]) {
    let output = "";
    await using terminal = new Bun.Terminal({
      data: (_, bytes) => {
        output += new TextDecoder().decode(bytes);
      },
    });
    const child = Bun.spawn([cli, "mcp", "install", "cursor"], { env: w.env, terminal });
    const wait = (text: string) =>
      until(
        () => Promise.resolve(output),
        (s) => s.includes(text) || child.exitCode !== null,
      );
    try {
      expect(await wait("Folder to share")).toContain("Folder to share");
      terminal.write("~/Sales reports\n");
      expect(await wait("[y/N]")).toContain(folder);
      expect(output).toContain("User-level");
      expect(existsSync(config)).toBe(false);
      if (choice === "replace") {
        renameSync(folder, join(w.home, "original"));
        mkdirSync(folder);
      }
      terminal.write(choice === "cancel" ? "\n" : "y\n");
      const code = await child.exited;
      if (choice === "confirm") {
        expect(code).toBe(0);
        expect(existsSync(config)).toBe(true);
        expect(output).toContain("rowbin mcp uninstall cursor --name");
      } else {
        expect(code).not.toBe(0);
        expect(existsSync(config)).toBe(false);
        expect((await rpc(w.home, { op: "shareList" })).items).toHaveLength(0);
      }
    } finally {
      if (child.exitCode === null) child.kill();
    }
  }
}, 30000);

test("reinstall reuses the exact desktop grant, repairs missing entries and rejects conflicts", async () => {
  await using w = await workspace();
  const config = cursor(w.home);
  const root = join(w.home, "Reports");
  mkdirSync(root);
  await w.configure("commands", [{ name: "report", command: "/bin/echo", enabled: true }]);
  const { share } = await rpc(w.home, {
    op: "shareConnect",
    client: "cursor",
    root,
    policy: { export: "deny", edit: "deny", commands: "ask" },
    commands: ["report"],
  });
  const args = ["mcp", "install", "cursor", "--folder", root];
  const plan = await w.run(...args, "--print");
  expect(plan).toMatchObject({
    existing: true,
    name: share.name,
    policy: share.policy,
    commands: ["report"],
    servers: [],
  });
  expect(JSON.stringify(plan)).not.toContain(share.selected.commands.report);
  const readable = await w.exec([...args, "--print"]);
  expect(readable.output).toContain("Export and copy");
  expect(readable.output).toContain("Selected commands  report");
  expect(readable.output).toContain(share.name);
  const expected = JSON.parse(readFileSync(config, "utf8"));
  const install = () => w.run(...args, "--yes");
  expect(await install()).toMatchObject({ status: "reused", name: share.name, registered: true });
  writeFileSync(config, "{}");
  const instructions = await w.run(...args, "--manual", "--yes");
  expect(instructions).toMatchObject({
    manual: true,
    registered: false,
    instructions: share.instructions,
  });
  expect(readFileSync(config, "utf8")).toBe("{}");
  expect((await rpc(w.home, { op: "shareList" })).items).toEqual([share]);
  expect(await install()).toMatchObject({ status: "reused", name: share.name, registered: true });
  expect(JSON.parse(readFileSync(config, "utf8"))).toEqual(expected);
  const changed = JSON.stringify({ mcpServers: { [share.name]: { command: "different" } } });
  writeFileSync(config, changed);
  await expect(install()).rejects.toThrow("matching");
  expect(readFileSync(config, "utf8")).toBe(changed);
  const list = await rpc(w.home, { op: "shareList" });
  expect(list.items).toEqual([share]);
  await expect(rpc(w.home, { op: "shareInstall", id: share.id, version: "stale" })).rejects.toThrow(
    "changed",
  );
}, 15000);

test("manual setup uses Desktop's configuration and distinguishes server checks from registration", async () => {
  await using w = await workspace();
  const config = cursor(w.home);
  const folder = join(w.home, "Data");
  mkdirSync(folder);
  for (const [client, key] of Object.entries({
    cursor: "mcpServers",
    vscode: "servers",
    gemini: "mcpServers",
    hermes: "mcp_servers",
    zed: "context_servers",
    windsurf: "mcpServers",
    custom: "mcpServers",
  })) {
    const args = ["mcp", "install", client, "--folder", folder, "--yes"];
    if (client === "cursor") args.push("--manual");
    const first = await w.run(...args);
    expect(first).toMatchObject({
      status: "manual",
      manual: true,
      serverVerified: true,
      registered: false,
      verified: false,
    });
    expect(first.tools).toBeGreaterThan(0);
    const share = (await rpc(w.home, { op: "shareList" })).items[0];
    expect(first.instructions).toEqual(share.instructions);
    const entry = JSON.parse(first.instructions.snippet)[key][first.name];
    expect(entry).toMatchObject(share.config);
    if (client === "vscode") expect(entry.type).toBe("stdio");
    const retry = await w.run(...args);
    expect(retry.name).toBe(first.name);
    expect(retry.instructions).toEqual(first.instructions);
  }
  expect(existsSync(config)).toBe(false);
  const cmd = ["mcp", "install", "claude", "--folder", folder, "--yes"];
  const exe = join(w.home, "claude");
  symlinkSync("/usr/bin/false", exe);
  await w.run("providers", "set", "claude", "--command", exe);
  unlinkSync(exe);
  await expect(w.run(...cmd)).rejects.toThrow("--manual");
  const manual = await w.run(...cmd, "--manual");
  expect(manual.instructions.snippet).toStartWith("claude mcp add --scope user --transport stdio");
  expect(manual.instructions.snippet).toContain("'--share'");
  const result = await w.exec([...cmd, "--manual"]);
  expect(result.output).toContain("Manual setup");
  expect(result.output).not.toContain("✓ Registered");
}, 30000);

test("connections and verify target one folder without exposing grant credentials or changing mcp list", async () => {
  await using w = await workspace();
  const config = cursor(w.home);
  const list = () => w.run("mcp", "connections");
  await w.configure("servers", [{ name: "other", enabled: false, command: cli }]);
  const servers = await w.run("mcp", "list");
  expect(await list()).toEqual([]);
  const root = join(w.home, "Reports");
  mkdirSync(root);
  const first = await w.run("mcp", "install", "cursor", "--folder", root, "--yes");
  const verify = (...args: string[]) => w.run("mcp", "verify", "cursor", ...args);
  expect(await verify()).toMatchObject({ status: "verified", verified: true, name: first.name });
  const { share: second } = await rpc(w.home, {
    op: "shareConnect",
    client: "cursor",
    root: w.home,
    manual: true,
  });
  const connections = await list();
  const summaries = await rpc(w.home, { op: "shareList", summary: true });
  expect(summaries.items[0]).toEqual({
    id: second.id,
    version: second.version,
    name: second.name,
    root: w.home,
    client: "cursor",
    manual: true,
  });
  expect(connections).toEqual([
    { name: second.name, client: "cursor", folder: w.home, manual: true },
    { name: first.name, client: "cursor", folder: root, manual: false },
  ]);
  expect((await w.exec(["mcp", "connections"])).output).toContain(first.name);
  expect(await w.run("mcp", "list")).toEqual(servers);
  await expect(verify()).rejects.toThrow("--folder");
  await expect(verify("--name", "missing")).rejects.toThrow("No matching");
  await expect(verify("--name", second.name, "--folder", root)).rejects.toThrow();
  expect(await verify("--folder", root)).toMatchObject({ registered: true, name: first.name });
  const manual = await verify("--name", second.name);
  expect(manual).toMatchObject({ serverVerified: true, verified: false, registered: false });
  expect(JSON.stringify(manual)).not.toContain(second.id);
  writeFileSync(config, "{}");
  await expect(verify("--name", first.name)).rejects.toThrow("matching");
  expect(readFileSync(config, "utf8")).toBe("{}");
}, 15000);

test("uninstall revokes just the chosen grant, even if the folder or client entry changed", async () => {
  await using w = await workspace();
  const config = cursor(w.home);
  const install = async (folder: string) => {
    mkdirSync(folder);
    return w.run("mcp", "install", "cursor", "--folder", folder, "--yes");
  };
  const first = await install(join(w.home, "first"));
  const second = await install(join(w.home, "second"));
  const args = ["mcp", "uninstall", "cursor"];
  const current = async () => (await rpc(w.home, { op: "shareList" })).items;
  const [b, a] = await current();
  await expect(w.run(...args, "--yes")).rejects.toThrow("--name");
  await expect(w.run(...args, "--name", first.name)).rejects.toThrow("--yes");
  await expect(rpc(w.home, { op: "shareRemove", id: a.id, version: "old" })).rejects.toThrow(
    "changed",
  );
  expect(await current()).toEqual([b, a]);
  expect(await w.run(...args, "--folder", first.folder, "--yes")).toMatchObject({
    name: first.name,
    revoked: true,
    removed: true,
  });
  expect(await current()).toEqual([b]);
  await expect(rpc(w.home, { op: "shareCatalog", id: a.id })).rejects.toThrow("revoked");
  expect(JSON.parse(readFileSync(config, "utf8")).mcpServers).toEqual({ [b.name]: b.config });
  const changed = JSON.stringify({ mcpServers: { [b.name]: { command: "different" } } });
  writeFileSync(config, changed);
  renameSync(second.folder, join(w.home, "moved"));
  const removal = await w.run(...args, "--name", second.name, "--yes");
  expect(removal).toMatchObject({ name: second.name, revoked: true, removed: false });
  expect(removal.next).toContain(second.name);
  expect(readFileSync(config, "utf8")).toBe(changed);
  expect(await current()).toEqual([]);
  await expect(w.run(...args, "--yes")).rejects.toThrow("No matching");
}, 15000);

test("Cursor works without a shell command and fails closed on malformed or linked settings", async () => {
  await using w = await workspace();
  const folder = join(w.home, "Sample");
  mkdirSync(folder);
  const dot = join(w.home, ".cursor");
  mkdirSync(dot);
  const path = join(dot, "mcp.json");
  writeFileSync(path, "{broken");
  const args = ["mcp", "install", "cursor", "--folder", folder];
  expect(await w.run(...args, "--print")).toMatchObject({ available: true, manual: false });
  await expect(w.run(...args, "--yes")).rejects.toThrow("manual setup");
  expect(readFileSync(path, "utf8")).toBe("{broken");
  expect(await w.run("mcp", "connections")).toEqual([]);
  const elsewhere = w.file("linked.json", "{}");
  unlinkSync(path);
  symlinkSync(elsewhere, path);
  await expect(w.run(...args, "--yes")).rejects.toThrow("manual setup");
  expect(readFileSync(elsewhere, "utf8")).toBe("{}");
  expect(await w.run("mcp", "connections")).toEqual([]);
  unlinkSync(path);
  writeFileSync(path, "{}");
  const redirected = join(w.home, "another-app");
  renameSync(dot, redirected);
  symlinkSync(redirected, dot);
  await expect(w.run(...args, "--yes")).rejects.toThrow("manual setup");
  expect(readFileSync(path, "utf8")).toBe("{}");
  expect(await w.run("mcp", "connections")).toEqual([]);
  unlinkSync(dot);
  renameSync(redirected, dot);
  expect(await w.run(...args, "--yes")).toMatchObject({ registered: true, verified: true });
}, 15000);

test("the installed stdio entry can read the onboarding sample and stops after revocation", async () => {
  await using w = await workspace();
  const config = cursor(w.home);
  const folder = join(w.home, "Rowbin sample");
  mkdirSync(folder);
  copyFileSync(join(import.meta.dir, "../examples/Sales.csv"), join(folder, "Sales.csv"));
  const { name } = await w.run("mcp", "install", "cursor", "--folder", folder, "--yes");
  const entry = JSON.parse(readFileSync(config, "utf8")).mcpServers[name];
  await w.configure("servers", [{ name, ...entry, enabled: true }]);
  async function call(tool: string, args = {}) {
    const job = await w.run("mcp", "call", name, tool, "--arguments", JSON.stringify(args));
    await w.run("approve", job.id, job.approval.id);
    return (await w.status(job.id, "completed")).result;
  }
  const files = await call("rowbin_list");
  expect(files.items).toMatchObject([{ path: "Sales.csv" }]);
  const data = await call("rowbin_inspect", { path: "Sales.csv" });
  expect(data.rows[0].cells[3]).toBe("Orders");
  expect(data.rows[12].cells[0]).toBe("Dec");
  expect(data.rows[12].cells[3]).toBe("406");
  await w.run("mcp", "uninstall", "cursor", "--yes");
  await expect(w.run("mcp", "tools", name)).rejects.toThrow();
}, 20000);
