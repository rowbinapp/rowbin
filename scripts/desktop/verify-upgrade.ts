// Upgrade an isolated, disposable profile populated by the published 0.8.0
// CLI. No downloads, real agent registrations or access to a user's profile.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { rpc } from "../../desktop/tests/bridge";
import { until } from "../../desktop/tests/service";

if (!process.argv[2]) throw Error("Pass the 0.8.0 rowbin executable and optionally the new one");
const previous = resolve(process.argv[2]);
const current = resolve(process.argv[3] || "target/debug/rowbin");
const home = mkdtempSync(join(realpathSync(tmpdir()), "rb-upgrade-"));
const env = { HOME: home, ROWBIN_HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin" };
const root = join(home, "folder");
mkdirSync(root);
const note = join(root, "report.md");
const table = join(root, "sales.csv");
writeFileSync(note, "Original");
writeFileSync(table, "Group,Amount\nNorth,7\nSouth,3\n");
writeFileSync(join(root, "unshared.zip"), "private");
async function broker<T>(
  cli: string,
  protocol: number,
  check: (
    run: (...args: string[]) => ReturnType<typeof JSON.parse>,
    call: (body: Record<string, unknown>) => ReturnType<typeof rpc>,
  ) => Promise<T>,
) {
  const proc = Bun.spawn([cli, "service"], { env, stdout: "ignore", stderr: "inherit" });
  const run = (...args: string[]) =>
    JSON.parse(execFileSync(cli, ["--json", ...args], { env, encoding: "utf8", timeout: 30000 }));
  try {
    await until(async () => existsSync(join(home, `workspace-v${protocol}.sock`)), Boolean, 30000);
    await until(
      async () => rpc(home, { op: "health" }, protocol).catch(() => null),
      (v) => v?.protocol === protocol,
    );
    return await check(run, (body) => rpc(home, body, protocol));
  } finally {
    proc.kill();
    await proc.exited;
  }
}
try {
  const state = await broker(previous, 8, async (run, call) => {
    assert.equal(run("health").version, "0.8.0");
    const { id: project } = run("project", "create", "Reports", "--root", root, "--wait");
    const g = await call({
      op: "shareSave",
      root,
      projects: [project],
      client: "custom",
      policy: { move: "allow", trash: "deny" },
    });
    const chart = run(
      "chart",
      "create",
      "--file",
      table,
      "--x",
      "Group",
      "--y",
      "Amount",
      "--aggregation",
      "sum",
      "--type",
      "bar",
    );
    const link = run("link", note).appLink;
    const proposal = run("propose", note, "--changes", '[{"type":"appendText","value":" local"}]');
    run("apply", proposal.id);
    const history = run("versions", "list", note);
    run("versions", "pin", note, history.versions.at(-1).id);
    const draft = await call({
      op: "edit",
      path: note,
      revision: run("status", note).revision,
      changes: [{ type: "appendText", value: " draft" }],
    });
    const pending = run("propose", note, "--changes", '[{"type":"appendText","value":" pending"}]');
    const features = {
      onboarded: true,
      format: "analysis",
      tools: { register: true, charts: true, sql: false, invoices: false, spreadsheets: true },
    };
    await call({ op: "setSettings", name: "workspaceFeatures", value: features });
    const pins = run("versions", "list", note);
    return { project, g, chart, link, draft, pending, features, pins };
  });
  const { project, g, chart, link, draft, pending, features, pins } = state;
  const dest = join(root, "moved.md");
  const id = await broker(current, 9, async (run, call) => {
    assert.equal(run("health").version, "0.9.0");
    assert.deepEqual(run("settings").workspaceFeatures, features);
    assert.equal(run("settings").copyOnAdd, false);
    assert.equal(run("chart", "show", chart.id).id, chart.id);
    assert.equal(run("project", "show", project).name, "Reports");
    const grant = (await call({ op: "shareList" })).items[0];
    assert.equal(grant.version, g.version);
    assert.deepEqual(grant.policy, g.policy);
    assert.deepEqual(grant.projects, g.projects);
    assert(!grant.otherFiles);
    const list = await call({ op: "shareCall", id: g.id, tool: "rowbin_list", arguments: {} });
    assert(!list.some((item: { path: string }) => item.path === "unshared.zip"));
    const meta = run("status", note);
    assert(meta.dirty && !meta.conflict);
    assert.equal(meta.revision, draft.revision);
    assert.deepEqual(run("versions", "list", note).versions, pins.versions);
    assert.equal(run("link", "--resolve", link).path, note);
    run("move", note, "--to", dest, "--revision", meta.revision);
    return meta.fileId;
  });
  await broker(current, 9, async (run) => {
    assert.equal(run("link", "--resolve", link).path, dest);
    assert.equal(run("status", dest).fileId, id);
    assert.equal(run("status", dest).revision, draft.revision);
    assert.equal(run("versions", "list", dest).active, pins.active);
    assert.deepEqual(run("versions", "list", dest).versions, pins.versions);
    assert.equal(run("proposals", "show", pending.id)[0].path, dest);
    assert.equal(run("inspect", dest).sections[0].text, "Original local draft");
    assert.equal(readFileSync(dest, "utf8"), "Original");
  });
  console.log(
    "0.8.0 → 0.9.0 passed. Draft, originals, versions, pin, proposal, link, project, chart, preferences and MCP grant survived upgrade, move and restart.",
  );
} finally {
  rmSync(home, { recursive: true, force: true });
}
