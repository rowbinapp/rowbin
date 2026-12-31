import { expect, test } from "bun:test";
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  openSync,
  readFileSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { cli, endpoint, until, workspace } from "./service";

const fixture = (name: string) => join(import.meta.dir, "fixtures", `${name}.pdf`);
const source = fixture("reader");

test("PDF pages, SQL, mixed OCR, exports and source isolation", async () => {
  await using w = await workspace();
  await w.run("ocr-packs", "default", "eng,rus");
  const file = join(w.home, "read.pdf");
  copyFileSync(source, file);
  const result = await w.run("ocr", file);
  expect(result.result).toMatchObject({ pages: 5, blank: 1, recognized: 3 });
  const rows = (await w.run("inspect", file)).sections;
  expect(rows.map((r: { method: string }) => r.method)).toEqual([
    "embedded",
    "ocr",
    "mixed",
    "ocr",
    "blank",
  ]);
  expect(rows[1].text).toContain("Москва");
  expect(rows[2].text.match(/Digital heading/g)).toHaveLength(1);
  expect(rows[2].text).toContain("Orange 120");
  expect(rows[3].text).toContain("Rotated shipment");
  expect((await w.run("inspect", file, "--search", "декабрь")).matched).toBe(1);
  const query = await w.run(
    "query",
    "SELECT _row,method,confidence FROM data WHERE content LIKE '%Invoice%' ORDER BY _row",
    "--file",
    file,
    "--range",
    "2:4",
  );
  expect(query.rows.map((r: unknown[]) => r.slice(0, 2))).toEqual([
    [2, "ocr"],
    [4, "ocr"],
  ]);
  expect(query.rows[0][2]).toBeGreaterThan(75);
  await w.restart();
  const target = join(w.home, "searchable.pdf");
  await w.run("export", file, "--format", "searchable-pdf", "--to", target);
  expect(readFileSync(target).subarray(0, readFileSync(source).length)).toEqual(
    readFileSync(source),
  );
  const copy = await w.run("inspect", target, "--range", "2:4");
  for (const row of copy.sections) expect(row.method).toBe("embedded");
  expect(copy.sections[0].text).toContain("Годовой");
  expect(copy.sections[1].text).toStartWith("Digital heading");
  expect(copy.sections[1].text).toContain("Orange 120");
  expect(copy.sections[2].text).toContain("9428");
  const md = join(w.home, "report.md");
  await w.run("export", file, "--format", "md", "--to", md, "--range", "2:3");
  expect(readFileSync(md, "utf8")).toStartWith("## Page 2");
  expect(readFileSync(md, "utf8")).not.toContain("Quarterly");
  await expect(w.run("export", file, "--format", "md", "--to", md)).rejects.toThrow("overwritten");
  await expect(
    w.run("propose", file, "--changes", '[{"type":"appendText","value":"X"}]'),
  ).rejects.toThrow("read-only");
  await expect(w.run("enrich", file, "--fields", "Label")).rejects.toThrow("read-only");
  expect(readFileSync(file)).toEqual(readFileSync(source));
  using api = endpoint((prompt) =>
    prompt.includes("Previous action:")
      ? "Invoice [1, page 2]"
      : JSON.stringify({ action: "inspect", source: 1, range: "1:4" }),
  );
  await w.run("providers", "set", "sample", "--url", api.url, "--model", "unit", "--default");
  const ask = await w.run("ask", "What is the amount?", "--file", file, "--range", "2:2");
  expect(ask.result.answer).toContain("page 2");
  expect(api.prompts).toHaveLength(2);
  expect(api.prompts[0]).toContain("[1, page 2] (ocr)\nInvoice 1024\nTotal amount 5842 euros");
  expect(api.prompts[0]).not.toMatch(/appendText|replaceParagraph|setCell/);
  expect(api.prompts[1]).toContain("5842");
  expect(api.prompts[1]).not.toMatch(
    /437|Orange 120|Quarterly report|Rotated shipment|%PDF|JVBERi0/,
  );
}, 50000);

test("agent inspection can narrow a PDF range and cannot leave it", async () => {
  await using w = await workspace();
  let range = "3";
  using api = endpoint((prompt) =>
    prompt.includes("Previous action:")
      ? "Done"
      : JSON.stringify({ action: "inspect", source: 1, range }),
  );
  await w.run("providers", "set", "sample", "--url", api.url, "--model", "unit", "--default");
  const inspect = async (requested: string) => {
    range = requested;
    await w.run("ask", "Inspect", "--file", source, "--range", "2:4");
    const prompt = api.prompts.at(-1) ?? "";
    expect(prompt).toContain("OCR confidence");
    expect(prompt).not.toContain("Quarterly report");
    return prompt.split("Previous action:").at(-1) ?? "";
  };
  const inside = await inspect("3");
  expect(inside).toContain("Orange 120");
  expect(inside).not.toMatch(/Invoice 1024|Rotated shipment/);
  const partial = await inspect("1:2");
  expect(partial).toContain("Invoice 1024");
  expect(partial).not.toMatch(/Orange 120|Rotated shipment/);
  expect(await inspect("1")).toContain("outside the pinned range");
}, 30000);

test("all eight language packs recognize real scans without a provider", async () => {
  await using w = await workspace();
  const samples = [
    "Annual",
    "Документы",
    "Rechnung",
    "Facture",
    "Factura",
    "Fatura",
    "Fattura",
    "Українська",
  ];
  for (const [i, lang] of ["eng", "rus", "deu", "fra", "spa", "por", "ita", "ukr"].entries()) {
    const reading = await w.run(
      "inspect",
      fixture("languages"),
      "--range",
      String(i + 1),
      "--pdf-languages",
      lang,
    );
    expect(reading.sections[0].text).toContain(samples[i]);
    expect(reading.sections[0].method).toBe("ocr");
  }
}, 45000);

test("OCR cancellation, resume, damaged inputs, range validation and stale sources", async () => {
  await using w = await workspace();
  const path = join(w.home, "report.pdf");
  copyFileSync(source, path);
  const stop = await w.run("ocr", path, "--range", "1:3", "--force", "--detach");
  await until(
    () => w.run("job", stop.id),
    (x) => x.events.some((e: { type: string }) => e.type === "progress"),
  );
  await w.run("cancel", stop.id);
  await w.status(stop.id, "cancelled");
  const resumed = await w.run("resume", stop.id);
  expect(resumed.result.pages).toBe(3);
  const stale = await w.run("ocr", path, "--force", "--detach");
  await w.run("cancel", stale.id);
  await w.status(stale.id, "cancelled");
  copyFileSync(fixture("languages"), path);
  await expect(w.run("resume", stale.id)).rejects.toThrow("changed");
  await expect(w.run("ocr", path, "--range", "3:1")).rejects.toThrow("pages");
  await expect(w.run("ocr", path, "--languages", "../bad")).rejects.toThrow("languages");
  await expect(w.run("status", fixture("locked"))).rejects.toThrow("Encrypted");
  writeFileSync(path, "broken");
  await expect(w.run("inspect", path)).rejects.toThrow("damaged");
}, 30000);

// Move the cross reference table to the end, with a sparse gap before it.
// The page objects and all of their original offsets stay unchanged.
function padded(path: string, size: number) {
  const data = readFileSync(source);
  const pos = data.indexOf("\nxref\n") + 1;
  const digits = String(size).length;
  let trailer = data
    .subarray(pos)
    .toString("ascii")
    .replace(/startxref\n\d+/, `startxref\n${"0".repeat(digits)}`);
  const index = size - trailer.length;
  trailer = trailer.replace(/startxref\n\d+/, `startxref\n${String(index).padStart(digits, "0")}`);
  const file = openSync(path, "w");
  try {
    writeSync(file, data.subarray(0, pos));
    writeSync(file, trailer, index, "ascii");
  } finally {
    closeSync(file);
  }
}
test("256 MiB PDF input uses page IO and retains other file limits", async () => {
  await using w = await workspace();
  const path = join(w.home, "large.pdf");
  const size = 256 * 1024 * 1024;
  padded(path, size);
  const result = await w.run("inspect", path, "--range", "1");
  expect(result.size).toBe(size);
  expect(result.sections[0].text).toContain("Quarterly report");
  expect(result.data).toBeUndefined();
  truncateSync(path, size + 1);
  await expect(w.run("status", path)).rejects.toThrow("256 MiB");
  const txt = w.file("large.txt", "");
  truncateSync(txt, 64 * 1024 * 1024 + 1);
  await expect(w.run("status", txt)).rejects.toThrow("64 MiB");
}, 30000);

test("MCP OCR jobs, PDF analysis and chunked exports stay inside the selected root", async () => {
  await using w = await workspace();
  for (const folder of ["shared", "other"]) {
    mkdirSync(join(w.home, folder));
    padded(join(w.home, folder, "reader.pdf"), 470000);
  }
  await w.configure(
    "servers",
    ["shared", "other"].map((name) => ({
      name,
      command: cli,
      args: ["mcp", "serve", "--root", join(w.home, name)],
      enabled: true,
    })),
  );
  const tools = await w.run("mcp", "tools", "shared");
  expect(tools.map((t: { name: string }) => t.name)).toContain("rowbin_ocr");
  async function tool(name: string, args: object, server = "shared", status = "completed") {
    const launch = await w.run(
      "mcp",
      "call",
      server,
      `rowbin_${name}`,
      "--arguments",
      JSON.stringify(args),
    );
    await w.run("approve", launch.id, launch.approval.id);
    return (await w.status(launch.id, status)).result;
  }
  async function completedJob(id: string) {
    const job = await until(
      () => tool("job", { id }),
      (job) => job.status !== "running",
    );
    expect(job.status).toBe("completed");
    return job;
  }
  async function read(name: "inspect" | "query", args: object) {
    const result = await tool(name, args);
    // Slow PDF reads return a scoped job instead of the page or rows.
    return result.pdfPending ? (await completedJob(result.id)).result : result;
  }
  const list = await tool("providers", {});
  expect(list.providers[0].command).toBeUndefined();
  const path = "reader.pdf";
  const ocr = await tool("ocr", { path, range: "2", languages: "eng,rus" });
  const done = await completedJob(ocr.id);
  expect(done.result.recognized).toBe(1);
  expect(done.events.map((e: { type: string }) => e.type)).not.toContain("approval");
  await tool("job", { id: ocr.id }, "other", "failed");
  expect((await read("inspect", { path, range: "2" })).sections[0].text).toContain("5842");
  expect(
    (await read("query", { path, range: "2", sql: "SELECT _row,method FROM data" })).rows,
  ).toEqual([[2, "ocr"]]);
  const launch = await tool("export", { path, format: "pdf" });
  const finished = await w.status(launch.id, "completed");
  let chunk = finished.result;
  const all: Buffer[] = [];
  expect(chunk.nextOffset).toBe(192 * 1024);
  await tool("export", { path, exportId: chunk.exportId, offset: 0 }, "other", "failed");
  await tool("export", { path, format: "txt", to: "injected.txt" }, "shared", "failed");
  for (;;) {
    all.push(Buffer.from(chunk.data, "base64"));
    if (chunk.nextOffset == null) break;
    chunk = await tool("export", { path, exportId: chunk.exportId, offset: chunk.nextOffset });
  }
  expect(Buffer.concat(all)).toEqual(readFileSync(join(w.home, "shared", path)));
  await tool("ocr", { path: "../other/reader.pdf" }, "shared", "failed");
  const txt = await tool("export", { path, format: "txt", range: "2", languages: "eng,rus" });
  const body = Buffer.from((await w.status(txt.id, "completed")).result.data, "base64").toString();
  expect(body).toContain("Москва");
  expect(body).not.toContain("Quarterly");
}, 45000);

test("OCR packs: catalog, SHA-256 verification, offline import, mixed OCR, removal and defaults", async () => {
  const { existsSync, readdirSync } = await import("node:fs");
  const { dirname, resolve } = await import("node:path");
  const cachedGreek = resolve(import.meta.dir, "../../target/pdf-build/tessdata/ell.traineddata");
  const bundledGerman = resolve(
    import.meta.dir,
    "../../target/pdf-runtime/Resources/tessdata/deu.traineddata",
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/pol.traineddata") return new Response("corrupted-bytes");
      if (url.pathname === "/ell.traineddata" && existsSync(cachedGreek))
        return new Response(Bun.file(cachedGreek));
      return new Response("not found", { status: 404 });
    },
  });
  try {
    await using w = await workspace({
      LANG: "en_US.UTF-8",
      ROWBIN_TESSDATA_BASE_URL: `http://127.0.0.1:${server.port}`,
    });
    const catalog = await w.run("ocr-packs", "list");
    expect(catalog.packs).toHaveLength(46);
    const bundled = catalog.packs
      .filter((p: { bundled: boolean }) => p.bundled)
      .map((p: { code: string }) => p.code);
    expect(bundled).toHaveLength(8);
    const files = readdirSync(dirname(bundledGerman)).filter((name) =>
      name.endsWith(".traineddata"),
    );
    expect(files.sort()).toEqual([...bundled, "osd"].map((code) => `${code}.traineddata`).sort());
    expect(catalog.defaultLanguages).toBe("eng");

    // Uninstalled catalog pack gives an actionable install message.
    const file = join(w.home, "sample.pdf");
    copyFileSync(fixture("languages"), file);
    await expect(w.run("ocr", file, "--range", "1", "--languages", "pol")).rejects.toThrow(
      "not installed",
    );

    // SHA-256 mismatch is rejected and never leaves a pack behind.
    await expect(w.run("ocr-packs", "install", "pol")).rejects.toThrow("Checksum mismatch");
    const afterBad = await w.run("ocr-packs", "list");
    expect(afterBad.packs.find((p: { code: string }) => p.code === "pol").installed).toBe(false);

    // Offline import rejects invalid/corrupt files, reserved osd, traversal, and bundled codes.
    const badPack = join(w.home, "broken.traineddata");
    writeFileSync(badPack, "not a tesseract model");
    await expect(w.run("ocr-packs", "import", badPack, "--code", "tst")).rejects.toThrow(
      "not a valid Tesseract",
    );
    await expect(w.run("ocr-packs", "import", bundledGerman, "--code", "osd")).rejects.toThrow(
      "valid 3-letter",
    );
    await expect(w.run("ocr-packs", "import", bundledGerman, "--code", "eng")).rejects.toThrow(
      "already bundled",
    );

    // Import a real Tesseract 5 LSTM pack locally under custom code `tst` and run mixed OCR (`eng,tst`).
    const localPack = join(w.home, "german-custom.traineddata");
    copyFileSync(bundledGerman, localPack);
    const imported = await w.run(
      "ocr-packs",
      "import",
      localPack,
      "--code",
      "tst",
      "--label",
      "Custom German",
    );
    expect(imported.packs.find((p: { code: string }) => p.code === "tst")).toMatchObject({
      code: "tst",
      name: "Custom German",
      installed: true,
      custom: true,
      bundled: false,
    });
    expect(await w.run("ocr-packs", "default", "eng,tst")).toBe("eng,tst");
    expect((await w.run("settings")).ocrLanguages).toBe("eng,tst");

    // Mixed bundled (`eng`) + user-imported (`tst`) OCR uses staged merged tessdata and recognizes German page 3.
    const reading = await w.run("inspect", file, "--range", "3");
    expect(reading.sections[0].method).toBe("ocr");
    expect(reading.sections[0].text).toContain("Rechnung");

    // Built-in packs cannot be removed; removing `tst` prunes it from ocrLanguages default.
    await expect(w.run("ocr-packs", "remove", "eng")).rejects.toThrow("cannot be removed");
    await w.run("ocr-packs", "remove", "tst");
    expect((await w.run("settings")).ocrLanguages).toBe("eng");

    // A local import can use a catalog code. Installing the pinned version restores its metadata.
    if (existsSync(cachedGreek)) {
      const greek = await w.run(
        "ocr-packs",
        "import",
        cachedGreek,
        "--code",
        "ell",
        "--label",
        "Offline Greek",
      );
      expect(greek.packs.find((p: { code: string }) => p.code === "ell")).toMatchObject({
        name: "Offline Greek",
        custom: true,
      });
      const installed = await w.run("ocr-packs", "install", "ell");
      expect(installed.packs.find((p: { code: string }) => p.code === "ell")).toMatchObject({
        code: "ell",
        name: "Greek",
        installed: true,
        custom: false,
        bundled: false,
      });
      await w.run("ocr-packs", "remove", "ell");
    }
  } finally {
    void server.stop(true);
  }
}, 45000);
