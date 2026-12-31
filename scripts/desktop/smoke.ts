import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

const home = mkdtempSync(join(realpathSync("/tmp"), "rowbin-smoke-"));
const env = { ...process.env, ROWBIN_HOME: home };
const bin = resolve("target/release/bundle/macos/Rowbin.app/Contents/MacOS");
const cli = join(bin, "rowbin");
const source = join(home, "NativeCheck.md");
const request = (...args: string[]) =>
  JSON.parse(execFileSync(cli, ["--json", ...args], { env, encoding: "utf-8", timeout: 10000 }));
const status = () => request("inspect", source);
const sample = (ext: string) => join(home, `Native.${ext}`);
const run = async (link?: string, warm?: string) => {
  const child = spawn(
    link ? "/usr/bin/open" : join(bin, "rowbin-desktop"),
    link
      ? ["-n", "-W", "-a", resolve(bin, "../.."), "--env", `ROWBIN_HOME=${home}`, link]
      : [source],
    {
      env,
      stdio: "inherit",
      timeout: 90000,
      killSignal: "SIGKILL",
    },
  );
  const ended = new Promise<number | null>((done, fail) => {
    child.once("error", fail);
    child.once("close", done);
  });
  if (warm) {
    const ready = join(home, "ready-for-link.txt");
    for (let i = 0; i < 600 && child.exitCode === null && !existsSync(ready); i++)
      await Bun.sleep(100);
    if (existsSync(ready) && child.exitCode === null) {
      assert.equal(request("open", warm).opened, warm);
    }
  }
  const code = await ended;
  assert.equal(code, 0, "Test webview exited unexpectedly");
  if (existsSync(join(home, "failure.txt")))
    throw Error(readFileSync(join(home, "failure.txt"), "utf8"));
  if (warm)
    assert.ok(
      existsSync(join(home, "ready-for-link.txt")),
      "Cold link did not open the expected editor",
    );
};
const service = spawn(cli, ["service"], { env, stdio: ["ignore", "ignore", "inherit"] });
try {
  for (let i = 0; i < 100 && !existsSync(join(home, "workspace-v10.sock")); i++)
    await Bun.sleep(50);
  assert(existsSync(join(home, "workspace-v10.sock")), "Local service did not start");
  writeFileSync(source, "# Native fixture");
  writeFileSync(join(home, "Sort me.txt"), "Original for review");
  for (const ext of ["xlsx", "docx", "csv"]) request("new", sample(ext));
  copyFileSync("desktop/tests/fixtures/reader.pdf", sample("pdf"));
  copyFileSync("desktop/tests/fixtures/Orders.parquet", sample("parquet"));
  assert.equal(
    execFileSync(
      "plutil",
      [
        "-extract",
        "CFBundleURLTypes.0.CFBundleURLSchemes.0",
        "raw",
        "-o",
        "-",
        resolve(bin, "..", "Info.plist"),
      ],
      { encoding: "utf8" },
    ).trim(),
    "rowbin",
  );
  const report = join(home, "Weekly.csv");
  writeFileSync(report, "Week,Sales\nW1,11\nW2,13\n");
  const chart = request(
    "chart",
    "create",
    "--file",
    report,
    "--title",
    "Native weekly trend",
    "--type",
    "line",
  );
  const templateFile = join(home, "templates.json");
  writeFileSync(
    templateFile,
    JSON.stringify([
      {
        name: "Concise",
        context: "document",
        action: "summarize",
        instructions: "Summarize in one sentence.",
      },
    ]),
  );
  request("configure", "templates", "--from", templateFile);
  // The picker must work offline. This endpoint never needs to start.
  request(
    "providers",
    "set",
    "offline",
    "--url",
    "http://127.0.0.1:9/v1",
    "--model",
    "local-base",
    "--default",
  );
  const cold = request("link", source, "--line", "1");
  await run(cold.appLink, chart.appLink);
  assert(existsSync(join(home, "opened-live-chart.txt")), "Missing live chart acknowledgement");
  assert.equal(request("chart", "show", chart.id).version, 1);
  console.log("Native cold link, live macOS open event and saved chart rendering passed.");
  assert.equal(request("templates", "show", "Concise").instructions, "Summarize in one sentence.");
  assert.equal(
    request("settings").providers.find((p: { id: string }) => p.id === "offline").model,
    "local-base",
  );
  console.log("Native template preview, model menu, keyboard dismissal and MCP draft passed.");
  assert.equal(request("changes", "list")[0].status, "completed");
  assert.equal(request("changes", "list")[1].status, "undone");
  assert.equal(readFileSync(join(home, "Sort me.txt"), "utf8"), "Original for review");
  assert(existsSync(join(home, "Filed")));
  console.log("Native MCP proposal, review link, approved move and reviewed undo passed.");
  assert.match(request("inspect", sample("pdf"), "--range", "2").sections[0].text, /Москва/);
  assert(request("providers", "catalog").providers.length > 100);
  assert.deepEqual(request("project", "list"), []);
  console.log(
    "Native actions, MCP revocation, Agent Activity, PDF/OCR, project search, page persistence, register and provider catalog passed.",
  );
  const word = request("inspect", sample("docx"));
  const book = request("inspect", sample("xlsx"));
  const csv = request("inspect", sample("csv"));
  assert.equal(word.sections[0].text, "Native Word test");
  assert.equal(book.rows[0].cells[0], "42");
  assert.equal(csv.rows[1].cells[1], "14");
  assert(csv.localVersion);
  assert.equal(request("versions", "list", sample("csv")).versions[0].origin, "restore");
  assert.match(readFileSync(sample("csv"), "utf8"), /,14,/);
  console.log("Native local versions, protected Save and history comparison and restore passed.");
  for (const item of [word, book, csv]) assert.equal(item.dirty, false);
  console.log("Native DOCX, XLSX, CSV editor load, draft, snapshot and save passed.");
  assert.equal(readFileSync(source, "utf8"), "# Saved");
  const first = status();
  assert.equal(first.dirty, true);
  assert.equal(first.sections[1].text, "Recovered on close");
  await run();
  assert.equal(status().dirty, false);
  assert.equal(readFileSync(source, "utf8"), "# Saved\nRecovered on close");
  console.log("Native save event, close flush, draft recovery and second save passed.");
} finally {
  if (service.exitCode === null)
    await new Promise<void>((done) => {
      service.once("close", () => done());
      service.kill("SIGTERM");
    });
  rmSync(home, { recursive: true, force: true });
}
