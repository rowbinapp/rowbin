/** Optional contract test with an installed OpenCode CLI and synthetic local endpoint.
 * The temporary service uses an isolated HOME. No user model account is needed. */
import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { rpc } from "../../desktop/tests/bridge";
import { toolReply, verifyToolFlow } from "../../desktop/tests/fixtures/tool-flow";
import { until, workspace } from "../../desktop/tests/service";

const cli = Bun.which("opencode");
if (!cli) throw Error("Install OpenCode to run this optional test.");
await using test = await workspace();
const requests: string[] = [];
const api = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/v1/models") return Response.json({ data: [{ id: "unit" }] });
    if (path !== "/v1/chat/completions") return new Response("", { status: 404 });
    const body = await request.json();
    if (body.model !== "unit") return new Response("", { status: 400 });
    requests.push(JSON.stringify(body.messages));
    const prompt = JSON.stringify(body.messages);
    const content = prompt.includes("Choose chart settings")
      ? JSON.stringify({
          type: "bar",
          x: "Region",
          y: ["Sales"],
          aggregation: "sum",
          sort: "valueDesc",
          title: "Regional sales",
        })
      : prompt.includes("Extract exactly one record")
        ? JSON.stringify({
            values: { supplier: { value: "Cedar", ref: 1, quote: "Supplier Cedar" } },
          })
        : prompt.includes("Project register count")
          ? JSON.stringify(
              prompt.includes("Tool result:")
                ? { answer: "There is one document." }
                : { action: "rowbin_query", sql: "SELECT COUNT(*) FROM data" },
            )
          : (toolReply(prompt) ?? "The total is 5842 euros [1, page 2]");
    const meta = { id: "chatcmpl-1", model: "unit", created: 13 };
    if (!body.stream)
      return Response.json({
        ...meta,
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      });
    const chunks = [
      { index: 0, delta: { role: "assistant", content }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: "stop" },
    ].map(
      (item) =>
        `data: ${JSON.stringify({ ...meta, object: "chat.completion.chunk", choices: [item] })}\n\n`,
    );
    return new Response(`${chunks.join("")}data: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  },
});
try {
  const dir = join(test.home, ".config", "opencode");
  mkdirSync(dir, { recursive: true });
  const model = "rowbintest/unit";
  writeFileSync(
    join(dir, "opencode.json"),
    JSON.stringify({
      model,
      providers: {
        rowbintest: {
          name: "Rowbin Test",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `http://127.0.0.1:${api.port}/v1`, apiKey: "local-fixture" },
          models: { unit: { name: "Unit Test" } },
        },
      },
    }),
  );
  await test.run("providers", "set", "opencode", "--command", cli, "--model", model, "--default");
  assert((await test.run("providers", "models", "opencode")).includes(model));
  const pdf = resolve("desktop/tests/fixtures/reader.pdf");
  const job = await test.run(
    "ask",
    "Which invoice amount is shown?",
    "--file",
    pdf,
    "--range",
    "2",
    // The test checks both English and Russian text, even on English-only hosts.
    "--pdf-languages",
    "eng,rus",
  );
  assert.match(job.result.answer, /5842/);
  assert(requests.some((s) => s.includes("Москва") && s.includes("5842")));
  assert(!requests.some((s) => /Quarterly report|Rotated shipment|Orange 120|JVBERi0/.test(s)));
  await verifyToolFlow(test, "opencode");
  assert(!requests.some((s) => s.includes("never shared")));
  const chartFile = test.file(
    "Sales.csv",
    "Region,Sales\nPrivate region,471932\nOther,200\nOther,300\n",
  );
  const suggestion = await rpc(test.home, {
    op: "start",
    mode: "chartSuggest",
    source: { path: chartFile },
    prompt: "Compare sales totals per region",
  });
  const suggested = await test.status(suggestion.id, "completed");
  assert.equal(suggested.result.spec.type, "bar");
  const chartPreview = await rpc(test.home, {
    op: "chart",
    action: "preview",
    source: suggested.result.source,
    spec: suggested.result.spec,
  });
  assert.deepEqual(chartPreview.data.series[0].values, [471932, 500]);
  assert.deepEqual(await test.run("chart", "list"), []);
  const sent = requests.find((s) => s.includes("Choose chart settings"));
  assert(sent?.includes("Region") && !sent.includes("Private region") && !sent.includes("471932"));
  console.log(
    "OpenCode returned chart settings from column metadata. Local aggregation and preview passed.",
  );
  const root = join(test.home, "Receipts");
  mkdirSync(root);
  writeFileSync(join(root, "sample.txt"), "Supplier Cedar\n");
  const { id } = await test.run("project", "create", "Supplier review", "--root", root, "--wait");
  const preview = await test.run(
    "project",
    "extract",
    id,
    "--fields",
    '[{"id":"supplier","label":"Supplier","type":"text"}]',
  );
  assert.equal(preview.approval.action.provider, "opencode");
  const before = requests.length;
  await test.run("approve", preview.id, preview.approval.id);
  const jobPreview = await until(
    () => test.run("job", preview.id),
    (r) => !["running", "waiting"].includes(r.status),
    90000,
  );
  assert.equal(jobPreview.status, "completed", JSON.stringify(jobPreview.result));
  assert.equal(jobPreview.result.preview[0].values.supplier.state, "verified");
  assert(requests.length > before);
  const scope = await test.run("project", "ask", id, "Project register count");
  assert.match(scope.result.answer, /one document/);
  const events = (await test.run("job", scope.id)).events;
  assert(events.some((e: { action?: string }) => e.action === "rowbin_query"));
  console.log(
    "OpenCode ACP discovery, PDF scope, streaming, SQL, enrichment, project chat and extraction passed over loopback.",
  );
} finally {
  await api.stop(true);
}
