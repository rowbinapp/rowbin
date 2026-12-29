import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { version } from "../../package.json";
import app from "../../src-tauri/tauri.conf.json";
import { cli, workspace } from "./service";

test("the CLI, desktop bundle and MCP handshake identify the same Rowbin release", async () => {
  await using w = await workspace();
  expect((await w.exec(["--version"])).output.trim()).toBe(`rowbin ${version}`);
  expect(app).toMatchObject({ productName: "Rowbin", identifier: "app.rowbin.desktop", version });
  expect(app.plugins["deep-link"].desktop.schemes).toEqual(["rowbin"]);
  const initialize = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "identity-test", version: "1" },
    },
  };
  const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
  const response = execFileSync(cli, ["mcp", "serve", "--root", w.home], {
    env: w.env,
    input: `${JSON.stringify(initialize)}\n${JSON.stringify(ready)}\n`,
    encoding: "utf8",
    timeout: 5000,
  });
  expect(JSON.parse(response.split("\n")[0]).result.serverInfo).toMatchObject({
    name: "rowbin",
    title: app.productName,
    version,
  });
});

test("JSON CLI handles syntax errors, local copies, export and stale discard", async () => {
  await using w = await workspace();
  const invalid = await w.exec(["inspect", "--json"]);
  expect(invalid.code).toBe(2);
  expect(JSON.parse(invalid.output).exitCode).toBe(2);
  const file = w.file("Recovery.md", "# Old\n");
  const original = await w.run("status", file);
  const edit = await w.exec(
    ["--json", "propose", file, "--changes", "-"],
    [{ type: "replaceText", find: "Old", value: "Recovered" }],
  );
  await w.run("apply", JSON.parse(edit.output).id);
  const current = await w.run("status", file);
  expect(current.dirty).toBe(false);
  expect(current.localVersion).toBeString();
  expect(current.revision).not.toBe(original.revision);
  expect(await w.run("drafts")).toHaveLength(0);
  expect(current.base).toBe(original.revision);
  const copy = join(w.home, "Review.md");
  await w.run("export", file, "--to", copy);
  expect(readFileSync(copy, "utf8")).toBe("# Recovered\n");
  await expect(w.run("export", file, "--to", copy)).rejects.toThrow();
  const stale = await w.exec(["--json", "discard", file, "--revision", original.revision]);
  expect(stale.code).toBe(3);
  expect((await w.run("status", file)).localVersion).toBe(current.localVersion);
  await w.run("discard", file, "--revision", current.revision);
  expect((await w.run("status", file)).localVersion).toBeNull();
  expect((await w.run("versions", "list", file)).versions).toHaveLength(2);
  expect(readFileSync(file, "utf8")).toBe("# Old\n");
}, 15000);

test("a detached job can be watched through approval and completion as NDJSON", async () => {
  await using w = await workspace();
  await w.configure("commands", [{ name: "say", enabled: true, command: "/bin/echo" }]);
  const { id } = await w.run("run", "say", "--detach", "--", "one two");
  const waiting = await w.run("watch", id);
  expect(waiting.status).toBe("waiting");
  await w.run("approve", id, waiting.approval.id);
  const stream = await w.exec(["--stream", "watch", id]);
  const messages = stream.output
    .trim()
    .split("\n")
    .map((x) => JSON.parse(x));
  expect(messages[0].id).toBe(id);
  expect(messages.some((e) => e.type === "decision" && e.allow)).toBe(true);
  expect(messages.at(-1).result.stdout).toBe("one two\n");
}, 12000);

test("only one concurrent proposal may update a revision and the local version survives restart", async () => {
  await using w = await workspace();
  const original = "Item,Count\nSample,1\n";
  const file = w.file("Items.csv", original);
  const { revision } = await w.run("status", file);
  const values = ["10", "20", "30", "40"];
  const proposals = await Promise.all(
    values.map((value) =>
      w.run(
        "propose",
        file,
        "--revision",
        revision,
        "--changes",
        JSON.stringify([{ type: "setCell", cell: "B2", value }]),
      ),
    ),
  );
  const attempts = await Promise.all(proposals.map(({ id }) => w.exec(["--json", "apply", id])));
  expect(attempts.map((result) => result.code).sort()).toEqual([0, 3, 3, 3]);
  const approved = values[attempts.findIndex((result) => result.code === 0)];
  const draft = await w.run("status", file);
  expect(draft.localVersion).toBeString();
  await w.restart();
  const recovered = await w.run("inspect", file);
  expect(recovered.revision).toBe(draft.revision);
  expect(recovered.rows[1].cells[1]).toBe(approved);
  expect(readFileSync(file, "utf8")).toBe(original);
  await w.run("save", file, "--revision", draft.revision);
  expect(readFileSync(file, "utf8")).toBe(original);
  await w.run("save", file, "--replace-original", "--revision", draft.revision);
  expect(readFileSync(file, "utf8")).toBe(`Item,Count\nSample,${approved}\n`);
}, 15000);
