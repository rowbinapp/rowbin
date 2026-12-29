import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cli, endpoint, until, workspace } from "./service";

test("streams SQL analysis, evidence, provider choice and a reviewed multi-file edit", async () => {
  await using ws = await workspace();
  const sales = ws.file("sales.csv", "Code,Amount\nABC,11\nDEF,13\n");
  const lookup = ws.file("names.csv", "Code,City\nABC,London\nDEF,Paris\n");
  using sample = endpoint((prompt, model) => {
    if (model !== "unit") return "wrong model";
    if (!prompt.includes("Previous action:"))
      return JSON.stringify({
        action: "query",
        sql: "select city,amount from data join data2 using(code) order by amount desc",
      });
    if (!prompt.includes("pendingReview"))
      return JSON.stringify({
        action: "propose",
        source: 2,
        changes: [{ type: "setCell", cell: "B3", value: "Lyon" }],
      });
    return JSON.stringify({
      answer: "Paris leads [2, row 3].",
      chart: { type: "bar", title: "Sales", labels: ["Paris", "London"], values: [13, 11] },
    });
  });
  await ws.run("providers", "set", "sample", "--model", "unit", "--url", sample.url, "--default");
  expect((await ws.run("providers", "check", "sample")).connected).toBe(true);
  expect(await ws.run("providers", "models", "sample")).toEqual(["unit"]);
  const { code, output } = await ws.exec([
    "--stream",
    "ask",
    "Compare sales",
    "--file",
    sales,
    "--file",
    lookup,
    "--skill",
    "Data analyst",
  ]);
  const records = output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(code).toBe(0);
  expect(records.filter((e) => e.type === "delta").length).toBeGreaterThan(1);
  expect(sample.prompts).toHaveLength(3);
  const result = records.at(-1).result;
  expect(result.evidence[0].rows).toEqual([
    ["Paris", 13],
    ["London", 11],
  ]);
  expect(result.chart.values).toEqual([13, 11]);
  const [proposal] = await ws.run("proposals", "list");
  expect(proposal.preview[0]).toMatchObject({ at: "B3", before: "Paris", after: "Lyon" });
  expect(readFileSync(lookup, "utf8")).toContain("Paris");
  await ws.run("apply", proposal.id);
  expect((await ws.run("inspect", lookup)).localVersion).toBeString();
  const copy = join(ws.home, "export.csv");
  await ws.run("export", lookup, "--to", copy);
  expect(readFileSync(copy, "utf8")).toContain("Lyon");
  expect(readFileSync(lookup, "utf8")).toContain("Paris");
  await ws.run("save", lookup, "--replace-original");
  expect(readFileSync(lookup, "utf8")).toContain("Lyon");
  await expect(ws.run("apply", proposal.id)).rejects.toThrow("already handled");
}, 20000);

test("per-row enrichment survives interruption without repeating completed calls", async () => {
  await using ws = await workspace();
  const file = ws.file("companies.csv", "Company\nFirst\nSecond\n");
  let first = 0,
    second = 0;
  let resolve: (s: string) => void = () => {};
  using api = endpoint(async (prompt) => {
    if (prompt.includes("Row 2:")) first++;
    if (prompt.includes("Row 3:") && ++second === 1)
      return new Promise<string>((r) => {
        resolve = r;
      });
    return JSON.stringify({
      values: { Industry: first && second ? "Hardware" : "Software" },
      sources: ["source"],
    });
  });
  await ws.run("providers", "set", "test", "--url", api.url, "--model", "unit", "--default");
  const launch = await ws.run("enrich", file, "--fields", "Industry", "--detach");
  try {
    await until(
      async () => second,
      (n) => n === 1,
    );
    await ws.run("cancel", launch.id);
    await ws.status(launch.id, "cancelled");
    await ws.restart();
    const { result } = await ws.run("resume", launch.id);
    expect(first).toBe(1);
    expect(second).toBe(2);
    expect(result.rows.map((r: { row: number }) => r.row)).toEqual([2, 3]);
    const [item] = await ws.run("proposals", "list");
    expect(item.preview).toHaveLength(3);
    expect(readFileSync(file, "utf8")).toBe("Company\nFirst\nSecond\n");
    await ws.run("apply", item.id, "--save");
    expect(readFileSync(file, "utf8")).toBe("Company,Industry\nFirst,Software\nSecond,Hardware\n");
  } finally {
    resolve("");
  }
}, 25000);

test("literal argv and external MCP calls each require a single-use user decision", async () => {
  await using ws = await workspace();
  await ws.configure("commands", [
    { name: "say", command: "/bin/echo", args: ["start"], enabled: true },
  ]);
  const action = await ws.run("run", "say", "--", "two words", "$(not-evaluated)");
  expect(action.approval.action.args).toEqual(["start", "two words", "$(not-evaluated)"]);
  await expect(ws.run("approve", action.id, "wrong")).rejects.toThrow();
  await ws.run("approve", action.id, action.approval.id);
  expect((await ws.status(action.id, "completed")).result.stdout).toBe(
    "start two words $(not-evaluated)\n",
  );
  await expect(ws.run("approve", action.id, action.approval.id)).rejects.toThrow();
  const blocked = await ws.run("run", "say");
  await ws.run("approve", blocked.id, blocked.approval.id, "--deny");
  expect((await ws.status(blocked.id, "failed")).result.error).toContain("declined");
  ws.file("note.txt", "First line\nLast line\n");
  await ws.configure("servers", [
    { name: "files", enabled: true, command: cli, args: ["mcp", "serve", "--root", ws.home] },
  ]);
  const tools = await ws.run("mcp", "tools", "files");
  expect(tools.some((t: { name: string }) => t.name === "rowbin_inspect")).toBe(true);
  expect(tools.some((t: { name: string }) => t.name === "rowbin_apply")).toBe(false);
  const call = await ws.run(
    "mcp",
    "call",
    "files",
    "rowbin_inspect",
    "--arguments",
    JSON.stringify({ path: "note.txt" }),
  );
  expect(call.status).toBe("waiting");
  await ws.run("approve", call.id, call.approval.id);
  expect((await ws.status(call.id, "completed")).result.sections[1].text).toBe("Last line");
}, 25000);

test("Streamable HTTP discovery and approved calls carry structured MCP results", async () => {
  await using w = await workspace();
  const received: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = (await request.json()) as {
        id?: number;
        method: string;
        params: { protocolVersion: string; arguments: { value: string } };
      };
      received.push(method);
      if (!id && id !== 0) return new Response(null, { status: 202 });
      const result =
        method === "initialize"
          ? {
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1.0" },
            }
          : method === "tools/list"
            ? {
                tools: [
                  { name: "hidden", inputSchema: { type: "object" } },
                  {
                    name: "echo",
                    inputSchema: { type: "object", properties: { value: { type: "string" } } },
                  },
                ],
              }
            : { content: [], structuredContent: { response: params.arguments.value } };
      return Response.json({ id, jsonrpc: "2.0", result });
    },
  });
  try {
    await w.configure("servers", [
      { name: "http", enabled: true, tools: ["echo"], url: `http://127.0.0.1:${server.port}/mcp` },
    ]);
    const tools = await w.run("mcp", "tools", "http");
    expect(tools[0].inputSchema.properties.value.type).toBe("string");
    expect(tools).toHaveLength(1);
    expect(received).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    received.length = 0;
    await expect(w.run("mcp", "call", "http", "hidden")).rejects.toThrow("not enabled");
    expect(received).toHaveLength(0);
    const task = await w.run(
      "mcp",
      "call",
      "http",
      "echo",
      "--arguments",
      JSON.stringify({ value: "from client" }),
    );
    expect(received).toHaveLength(0);
    await w.run("approve", task.id, task.approval.id);
    expect((await w.status(task.id, "completed")).result).toEqual({ response: "from client" });
    expect(received).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    received.length = 0;
    const pending = await w.run("mcp", "call", "http", "echo");
    await w.configure("servers", []);
    await w.run("approve", pending.id, pending.approval.id);
    expect((await w.status(pending.id, "failed")).result.error).toContain("disabled");
    expect(received).toHaveLength(0);
  } finally {
    await server.stop(true);
  }
}, 20000);

test("line ranges constrain model context, earlier turns, SQL, inspection and edits", async () => {
  await using ws = await workspace();
  const file = ws.file("Plan.md", "Opening private_code\r\nApproved text\r\nDo not share\r\n");
  const args = ["--file", file, "--range", "2:2"];
  expect((await ws.run("inspect", file, "--range", "2")).sections).toEqual([
    { index: 2, text: "Approved text", truncated: false },
  ]);
  expect((await ws.run("query", "select * from data", ...args)).rows).toEqual([
    [2, "Approved text"],
  ]);
  await expect(ws.run("inspect", file, "--range", "A1")).rejects.toThrow(/line or paragraph/);
  const steps = [
    { answer: "private_code" },
    { action: "inspect", range: "1:3" },
    { action: "query", sql: "select * from data" },
    { action: "propose", changes: [{ type: "replaceText", find: "Opening", value: "Updated" }] },
    { action: "propose", changes: [{ type: "replaceText", find: "Approved", value: "Reviewed" }] },
    { answer: "Done" },
  ];
  using api = endpoint(() => JSON.stringify(steps.shift()));
  await ws.run("providers", "set", "sample", "--model", "unit", "--url", api.url, "--default");
  const { thread } = await ws.run("ask", "Whole file", "--file", file);
  const job = await ws.run("ask", "Edit this line", ...args, "--thread", thread);
  expect(job.result.proposals).toHaveLength(1);
  expect(job.result.evidence[0].rows).toEqual([[2, "Approved text"]]);
  expect(api.prompts[0]).toContain("private_code");
  expect(api.prompts).toHaveLength(6);
  for (const prompt of api.prompts.slice(1)) {
    expect(prompt).not.toContain("private_code");
    expect(prompt).not.toContain("Do not share");
    expect(prompt).toContain("Approved text");
  }
  expect(api.prompts.at(-1)).toContain("outside the selected text");
  await ws.run("apply", job.result.proposals[0], "--save");
  expect(readFileSync(file, "utf8")).toBe(
    "Opening private_code\r\nReviewed text\r\nDo not share\r\n",
  );
}, 20000);

test("a long first preview preserves space for every attachment", async () => {
  await using w = await workspace();
  const a = w.file("Transcript.txt", `${"z".repeat(8_000)}\n`.repeat(30));
  const b = w.file("Closing.md", "One small reference");
  using api = endpoint(() => JSON.stringify({ answer: "Both provided." }));
  await w.run("providers", "set", "mock", "--url", api.url, "--model", "unit", "--default");
  await w.run("ask", "Read the second file", "--file", a, "--file", b);
  expect(api.prompts[0]).toContain("Transcript.txt");
  expect(api.prompts[0]).toContain("Closing.md");
  expect(api.prompts[0]).toContain("One small reference");
  expect(api.prompts[0]).toContain('"alias":"data2"');
  expect(api.prompts[0].length).toBeLessThan(66_000);
});

test("agent can draft an empty note and Word document but cannot append outside a pin", async () => {
  await using w = await workspace();
  const note = w.file("Draft.md", "");
  const doc = join(w.home, "Letter.docx");
  await w.run("new", doc);
  const value = "First & foremost\n\n  Keep <these> spaces.  ";
  using api = endpoint((prompt) => {
    if (prompt.includes("Previous action:")) return "Sent for review.";
    return JSON.stringify({
      action: "propose",
      source: 1,
      changes: [{ type: "appendText", value }],
    });
  });
  await w.run("providers", "set", "local", "--url", api.url, "--model", "unit", "--default");
  for (const file of [note, doc]) {
    const bytes = readFileSync(file);
    const reply = await w.run("ask", "Write the introduction", "--file", file);
    const [id] = reply.result.proposals;
    expect(id).toBeString();
    expect(api.prompts.at(-1)).toContain("appendText");
    expect((await w.run("proposals", "show", id))[0].preview).toMatchObject([
      { before: "", after: value },
    ]);
    await w.run("apply", id);
    expect(readFileSync(file)).toEqual(bytes);
    const content = await w.run("inspect", file);
    expect(content.sections.map((s: { text: string }) => s.text)).toEqual(value.split("\n"));
    await w.run("save", file);
    const limited = await w.run("ask", "Add a paragraph", "--file", file, "--range", "1:1");
    expect(limited.result.proposals).toEqual([]);
    expect(await w.run("proposals", "list")).toHaveLength(0);
    expect(api.prompts.at(-1)).toContain("outside the selected");
  }
}, 20000);
