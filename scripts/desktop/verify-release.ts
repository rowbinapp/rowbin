// Verify the actual, unpacked app with only system tools visible to its service.
// All files, prompts and profile settings here are synthetic and local.
import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { version } from "../../package.json";

const cli = resolve(process.argv[2] || "release/rowbin");
const windows = process.platform === "win32";
// The extracted Linux service runs without a mount. Exercise the actual
// AppImage as the independently launched MCP server when it is provided.
const image =
  process.platform === "linux" && process.argv[4] ? resolve(process.argv[4]) : undefined;
const temp = mkdtempSync(join(realpathSync(windows ? tmpdir() : "/tmp"), "rowbin-release-"));
const home = windows ? join(temp, "workspace") : temp;
const env = {
  HOME: home,
  ROWBIN_HOME: home,
  ...(image && { APPIMAGE: image }),
  PATH: windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32") : "/usr/bin:/bin",
  ...(windows
    ? {
        SystemRoot: process.env.SystemRoot,
        TEMP: temp,
        TMP: temp,
        LOCALAPPDATA: temp,
        USERPROFILE: temp,
      }
    : {}),
  LANG: "en_US.UTF-8",
};
const service = spawn(cli, ["service"], { env, stdio: ["ignore", "ignore", "inherit"] });
const run = (...args: string[]) =>
  JSON.parse(
    execFileSync(cli, ["--json", ...args], {
      env,
      encoding: "utf-8",
      timeout: 60000,
    }),
  );

function verifyWorkflow(id: string) {
  const workflow = (action: string, ...args: string[]) =>
    run("project", "workflow", action, id, ...args);
  const saved = workflow(
    "save",
    JSON.stringify({
      name: "Cedar invoices",
      filter: "Cedar.txt",
      fields: ["total", "team"],
      view: "payable",
    }),
  );
  assert.equal(saved.definition.shared, false);
  const first = workflow("preview", saved.id);
  assert.equal(first.total, 1);
  const batch = workflow("run", saved.id, "--preview", first.preview);
  const changes = [{ file: first.files[0].id, values: { total: 225 } }];
  const ready = workflow(
    "review",
    batch.run,
    "--version",
    "1",
    "--changes",
    JSON.stringify(changes),
  );
  assert.equal(ready.unresolved, 0);
  assert.equal(ready.projected.total.USD, 225);
  workflow("apply", batch.run, "--version", String(ready.version), "--confirm");
  const again = workflow("preview", saved.id);
  assert.equal(again.counts.unchanged, 1);
  assert.equal(again.requests, 0);
  assert.equal(again.current.total.USD, 225);
  console.log("Packaged workflow preview, manual review, apply and unchanged rerun passed.");
}

try {
  for (let i = 0; i < 120 && !existsSync(join(home, "workspace-v10.sock")); i++)
    await Bun.sleep(50);
  assert(existsSync(join(home, "workspace-v10.sock")), "Bundled service did not start");
  const health = run("health");
  assert.equal(health.protocol, 10);
  assert.equal(health.version, version);
  assert.equal(run("settings").versionHistoryLimit, 10);
  const folder = join(home, "organize");
  run("mkdir", folder);
  const source = join(folder, "original.zip");
  const copy = join(folder, "copy.zip");
  const moved = join(folder, "moved.zip");
  const opaque = Buffer.from([0, 255, 23, 76, 0]);
  writeFileSync(source, opaque);
  const status = run("status", source);
  assert.equal(status.supported, false);
  assert.equal(run("list", folder, "--supported-only").length, 0);
  run("duplicate", source, "--to", copy, "--revision", status.revision);
  run("move", source, "--to", moved, "--revision", status.revision);
  assert(!existsSync(source));
  assert.deepEqual(readFileSync(moved), opaque);
  assert.deepEqual(readFileSync(copy), opaque);
  assert.equal(run("status", moved).fileId, status.fileId);
  assert.notEqual(run("status", copy).fileId, status.fileId);
  const plan = join(home, "organize.json");
  const subfolder = join(folder, "Archive", "Quarter 4");
  const destination = join(subfolder, "File 01.zip");
  writeFileSync(
    plan,
    JSON.stringify({
      title: "Organize downloads",
      operations: [
        { type: "mkdir", path: subfolder },
        { type: "move", path: moved, to: destination },
        { type: "move", path: copy, to: join(folder, "File 02.zip"), selected: false },
      ],
    }),
  );
  const review = run("changes", "plan", "--file", plan);
  assert.equal(review.status, "pending");
  assert.equal(review.counts.conflicts, 0);
  assert.equal(review.counts.selected, 3);
  assert.equal(run("link", "--resolve", review.appLink).id, review.id);
  assert(existsSync(moved) && !existsSync(subfolder));
  const publish = (id: string) => run("changes", "apply", id, "--version", "1", "--confirm");
  assert.equal(publish(review.id).counts.completed, 3);
  assert(!existsSync(moved) && existsSync(copy));
  assert.deepEqual(readFileSync(destination), opaque);
  assert.equal(run("status", destination).fileId, status.fileId);
  const reverse = run("changes", "undo", review.id);
  assert.equal(reverse.counts.selected, 1);
  assert(existsSync(destination));
  assert.equal(publish(reverse.id).status, "completed");
  assert.equal(run("changes", "show", review.id).status, "undone");
  assert.deepEqual(readFileSync(moved), opaque);
  assert(existsSync(subfolder) && !existsSync(destination));
  console.log(
    "Packaged change set, deep link, nested folders, skipped file, identity and reviewed undo passed.",
  );
  if (process.platform === "linux") {
    // The isolated service's HOME also keeps this test out of the user's Trash.
    const trash = join(home, ".local/share/Trash");
    run("trash", copy, "--confirm");
    assert(!existsSync(copy));
    assert.deepEqual(readFileSync(join(trash, "files/copy.zip")), opaque);
    assert(existsSync(join(trash, "info/copy.zip.trashinfo")));
  }
  assert.deepEqual(run("templates", "list"), []);
  const template = {
    name: "Monthly check",
    context: "table",
    action: "ask",
    instructions: "Verify the monthly totals.",
    enabled: true,
  };
  const hello = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "release", version: "1" },
    },
  };
  const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
  const handshake = execFileSync(cli, ["mcp", "serve", "--root", home], {
    env,
    encoding: "utf8",
    timeout: 15000,
    input: `${[hello, ready].map((value) => JSON.stringify(value)).join("\n")}\n`,
  });
  assert.equal(JSON.parse(handshake.split("\n")[0]).result.serverInfo.version, health.version);
  // Use an isolated editor configuration to check the exact command that a
  // client outside the bundle would launch, including custom profile routing.
  const cursor = join(temp, ".cursor", "mcp.json");
  mkdirSync(dirname(cursor));
  writeFileSync(cursor, "{}");
  const setup = ["mcp", "install", "cursor", "--folder", folder];
  assert.equal(run(...setup, "--print").available, true);
  assert.deepEqual(run("mcp", "connections"), []);
  const connection = run(...setup, "--yes");
  assert(connection.registered && connection.verified);
  const registered = JSON.parse(readFileSync(cursor, "utf8")).mcpServers[connection.name];
  if (windows) {
    assert.equal(realpathSync(registered.command), realpathSync(cli));
    assert.deepEqual(registered.args.slice(-2), ["--profile", home]);
  } else {
    assert.equal(registered.command, "/usr/bin/env");
    assert.equal(registered.args[0], `ROWBIN_HOME=${home}`);
    assert.equal(realpathSync(registered.args[1]), realpathSync(image ?? cli));
    assert.equal(registered.args[2], image ? "--cli" : "mcp");
  }
  assert(registered.args.includes("--share") && !registered.args.includes("--root"));
  assert.equal(run("mcp", "verify", "cursor").verified, true);
  assert.equal(run("mcp", "uninstall", "cursor", "--yes").removed, true);
  assert.deepEqual(JSON.parse(readFileSync(cursor, "utf8")).mcpServers, {});
  console.log("Packaged MCP setup, scoped executable, verification and removal passed.");
  if (process.platform !== "darwin") {
    const desktop = process.argv[3]
      ? resolve(process.argv[3])
      : join(dirname(cli), windows ? "rowbin-desktop.exe" : "rowbin-desktop");
    assert(existsSync(desktop), `Missing desktop launcher ${desktop}`);
    const gui = spawn(desktop, [], {
      env: { ...process.env, ROWBIN_HOME: home },
      stdio: "inherit",
    });
    try {
      await Bun.sleep(5000);
      assert.equal(gui.exitCode, null, "Desktop exited on launch");
      assert.equal(gui.signalCode, null, "Desktop terminated on launch");
      if (process.platform === "linux") {
        // A process can survive startup without ever showing a window in Xvfb.
        const window = execFileSync("xwininfo", ["-name", "Rowbin", "-stats"], {
          encoding: "utf8",
          timeout: 5000,
        });
        assert.match(window, /Map State: IsViewable/);
      }
    } finally {
      if (gui.exitCode === null && gui.signalCode === null)
        await new Promise<void>((done) => {
          gui.once("close", () => done());
          gui.kill();
        });
    }
  }
  const config = join(home, "templates.json");
  writeFileSync(config, JSON.stringify([template]));
  run("configure", "templates", "--from", config);
  assert.deepEqual(run("templates", "show", template.name), template);
  const listing = run("templates", "list");
  assert.equal(listing[0].name, template.name);
  assert.equal(listing[0].instructions, undefined);
  console.log("Packaged template configuration and CLI lookup passed.");
  const file = join(home, "Sales.csv");
  const initial = "Name,Amount\nA,6\nB,8\n";
  writeFileSync(file, initial);
  const orders = join(home, "Orders.parquet");
  copyFileSync(resolve("desktop/tests/fixtures/Orders.parquet"), orders);
  const dataset = run("inspect", orders, "--limit", "2");
  assert.equal(dataset.engine, "duckdb");
  assert.equal(dataset.total, 12048);
  assert.equal(dataset.rows.length, 2);
  const revenue = run(
    "dataset",
    "calculation",
    orders,
    "--search",
    "North",
    "--sum",
    "Revenue",
    "--limit",
    "1",
  );
  assert.deepEqual(revenue.counts, { included: 2409, review: 603, filtered: 9036 });
  assert.equal(revenue.items.length, 1);
  assert.deepEqual(
    run("query", "select sum(Units) from data where Region = 'North'", "--file", orders).rows,
    [[102384]],
  );
  const csv = join(home, "North's orders.csv");
  assert.equal(
    run("query", "SELECT Units FROM data WHERE Region='North'", "--file", orders, "--export", csv)
      .exported,
    3012,
  );
  assert.equal(readFileSync(csv, "utf8").trim().split("\n").length, 3013);
  assert.deepEqual(
    run("query", "SELECT count(*), sum(Units) FROM data", "--engine", "duckdb", "--file", csv).rows,
    [[3012, 102384]],
  );
  const regions = join(home, "regions.tsv");
  writeFileSync(regions, "code\tarea\nNorth\tNorth Coast\nEast\tEast Coast\n");
  assert.deepEqual(
    run(
      "query",
      "SELECT area, count(*) FROM data JOIN data2 ON Region=code GROUP BY area ORDER BY area",
      "--file",
      orders,
      "--file",
      regions,
    ).rows,
    [
      ["East Coast", 3012],
      ["North Coast", 3012],
    ],
  );
  console.log("Packaged offline DuckDB, Parquet and streaming CSV export passed.");
  const bookmark = run("link", file, "--range", "A1:B3");
  assert.match(bookmark.appLink, /^rowbin:\/\/file\//);
  assert.equal(run("link", "--resolve", bookmark.appLink).range, "A1:B3");
  const chart = run(
    "chart",
    "create",
    "--file",
    file,
    "--x",
    "Name",
    "--y",
    "Amount",
    "--aggregation",
    "sum",
  );
  assert.deepEqual(chart.data.series[0].values, [6, 8]);
  assert.equal(run("link", "--resolve", chart.appLink).id, chart.id);
  for (const format of ["svg", "png"]) {
    const image = join(home, `Sales.${format}`);
    run("chart", "export", chart.id, "--output", image);
    const bytes = readFileSync(image);
    if (format === "png") assert.equal(bytes.toString("ascii", 1, 4), "PNG");
    else assert.match(bytes.toString(), /<svg/);
  }
  const selected = run(
    "query",
    "SELECT _row FROM data WHERE Amount > 6",
    "--file",
    file,
    "--select-for",
    "1",
  );
  assert(selected.selectionId);
  assert.deepEqual(selected.rows, [[3]]);
  const proposal = run(
    "propose",
    file,
    "--changes",
    JSON.stringify([{ type: "setCell", cell: "B2", value: "19" }]),
  );
  run("apply", proposal.id);
  run("save", file);
  const saved = run("chart", "show", chart.id);
  assert.equal(saved.stale, true);
  assert.deepEqual(saved.data.series[0].values, [6, 8]);
  const preview = run("chart", "refresh", chart.id);
  assert.deepEqual(preview.data.series[0].values, [19, 8]);
  assert.equal(run("chart", "show", chart.id).version, 1);
  const refreshed = run(
    "chart",
    "refresh",
    chart.id,
    "--version",
    "1",
    "--confirm",
    preview.previewToken,
  );
  assert.deepEqual(refreshed.data.series[0].values, [19, 8]);
  assert.equal(refreshed.appLink, chart.appLink);
  assert.equal(run("chart", "list", "--status", "saved")[0].appLink, chart.appLink);
  const sample = run(
    "chart",
    "create",
    "--file",
    resolve("desktop/examples/Sales.csv"),
    "--x",
    "Quarter",
    "--y",
    "Revenue",
    "--aggregation",
    "sum",
  );
  assert.deepEqual(sample.data.series[0].values, [62750, 81700, 99000, 124400]);
  const calculation = run(
    "chart",
    "calculation",
    sample.id,
    "--version",
    "1",
    "--category",
    "Q1",
    "--series",
    "Revenue",
  );
  assert.equal(calculation.value, 62750);
  assert.deepEqual(
    calculation.items.map((row: { value: number }) => row.value),
    [18400, 20750, 23600],
  );
  assert.equal(run("link", "--resolve", calculation.items[1].appLink).range, "B3");
  console.log("Packaged chart links, snapshots, refresh, PNG, SVG and quarterly example passed.");
  const versions = run("versions", "list", file);
  assert(versions.active);
  assert.equal(readFileSync(file, "utf8"), initial);
  assert.equal(run("versions", "diff", file, versions.versions[1].id).changes[0].after, "19");
  run("save", file, "--replace-original");
  assert.match(readFileSync(file, "utf8"), /A,19/);
  run("versions", "restore", file, versions.versions[1].id);
  assert.equal(run("inspect", file).rows[1].cells[1], "6");
  assert.match(readFileSync(file, "utf8"), /A,19/);
  console.log("Packaged SQL selection, proposal, local save, publish and restore passed.");
  const src = join(home, "Mixed.pdf");
  const dest = join(home, "Searchable.pdf");
  copyFileSync("desktop/tests/fixtures/reader.pdf", src);
  const catalog = run("providers", "catalog");
  assert(catalog.providers.length >= 330);
  assert.equal(
    run("providers", "set", "local", "--preset", "ollama").url,
    "http://127.0.0.1:11434/v1",
  );
  // The fixture contains both English and Russian, irrespective of the runner's locale.
  assert.equal(run("ocr-packs", "default", "eng,rus"), "eng,rus");
  assert.equal(run("ocr", src).result.recognized, 3);
  assert.deepEqual(
    run("query", "SELECT _row,method FROM data WHERE content LIKE '%5842%'", "--file", src).rows,
    [[2, "ocr"]],
  );
  run("export", src, "--format", "searchable-pdf", "--to", dest);
  assert.match(run("inspect", dest, "--range", "2").sections[0].text, /Москва/);
  if (process.platform === "darwin")
    execFileSync("xcrun", ["swift", "scripts/desktop/verify-pdf.swift", src, dest], {
      stdio: "inherit",
      timeout: 90000,
    });
  console.log("Offline provider catalog, OCR, PDF SQL and searchable export passed.");

  const fixtures = join(home, "Invoices");
  mkdirSync(fixtures);
  for (const file of ["Cedar.txt", "Harbor.md", "Linden.txt", "Willow.md", "Teams.csv"]) {
    copyFileSync(join("desktop/examples/Invoices", file), join(fixtures, file));
  }
  const proj = run("project", "create", "Invoices", "--root", fixtures, "--wait");
  const id = proj.id;
  assert.equal(proj.files, 5);
  assert.equal(proj.errors, 0);
  const hits = run("project", "search", "proofs", "--project", id).items;
  assert.equal(hits[0].name, "Harbor.md");
  assert.match(
    run("project", "passage", id, hits[0].file, hits[0].revision, String(hits[0].part)).body,
    /proofs/,
  );
  const link = run("project", "records", id, "--kind", "csv").items[0];
  const layout = {
    fields: [
      { id: "total", label: "Total", type: "currency", currencyCode: "USD" },
      {
        id: "team",
        label: "Team",
        type: "link",
        lookup: { field: "document", file: link.id, key: "Document", display: "Team" },
      },
    ],
    views: [
      { id: "payable", name: "Payable", filters: [{ field: "team", op: "filled" }], group: "team" },
    ],
    blocks: [
      { id: "title", type: "heading", text: "Accounts payable" },
      { id: "table", type: "view", view: "payable" },
    ],
  };
  run("project", "layout", id, JSON.stringify(layout), "--version", String(proj.version));
  const pending = run("project", "records", id);
  const entries = pending.items
    .filter((r: { id: string }) => r.id !== link.id)
    .map((r: { id: string; revision: string }) => ({ file: r.id, revision: r.revision }));
  assert.equal(entries.length, 4);
  assert.deepEqual(run("project", "query", id, "SELECT count(Team) FROM data").rows, [[0]]);
  const decisions = run(
    "project",
    "review",
    id,
    "accept",
    JSON.stringify(entries),
    "--epoch",
    String(pending.epoch),
  );
  assert.equal(decisions.reviewed, 4);
  const payable = run("project", "calculation", id, "--view", "payable");
  assert.equal(payable.value, 4);
  assert.deepEqual(payable.counts, { included: 4, review: 0, filtered: 1 });
  assert.deepEqual(
    run(
      "project",
      "query",
      id,
      "SELECT Team,count(*) FROM data GROUP BY Team ORDER BY Team",
      "--view",
      "payable",
    ).rows,
    [
      ["Marketing", 2],
      ["Operations", 2],
    ],
  );
  const output = join(home, "Payable.xlsx");
  assert.equal(run("project", "export", id, output, "--view", "payable").rows, 4);
  assert.equal(run("inspect", output).rows[1].cells.at(-1), "Marketing");
  verifyWorkflow(id);
  run("project", "remove", id, "--confirm");
  assert(existsSync(join(fixtures, "Cedar.txt")));
  const scanned = run("project", "create", "Search", "--root", home, "--wait");
  const scan = run("project", "search", "Москва", "--project", scanned.id, "--kind", "pdf").items;
  assert(
    scan.some(
      (s: { name: string; part: number; method: string }) =>
        s.name === "Mixed.pdf" && s.part === 2 && s.method === "ocr",
    ),
  );
  run("project", "remove", scanned.id, "--confirm");
  console.log(
    "Packaged project search, OCR evidence, spreadsheet links, review, SQL and XLSX export passed.",
  );
} finally {
  if (service.exitCode === null)
    await new Promise<void>((done) => {
      service.once("close", () => done());
      service.kill("SIGTERM");
    });
  rmSync(temp, { recursive: true, force: true });
}
