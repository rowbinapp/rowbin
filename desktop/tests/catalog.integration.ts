import { expect, test } from "bun:test";
import { toolReply, verifyToolFlow } from "./fixtures/tool-flow";
import { cli, endpoint, workspace } from "./service";

test("offline catalog, direct presets and saved profiles stay separate", async () => {
  await using w = await workspace();
  const page = await w.run("providers", "catalog");
  expect(page.providers.length).toBeGreaterThan(320);
  const direct = page.providers.filter((p: { route: string }) => p.route === "direct");
  expect(direct.map((p: { id: string }) => p.id).sort()).toEqual(
    "openai anthropic google openrouter deepseek groq xai mistral togetherai fireworks-ai zai moonshotai opencode opencode-go cerebras cohere perplexity-agent nvidia alibaba minimax siliconflow"
      .split(" ")
      .sort(),
  );
  for (const preset of direct) {
    expect(preset.url).toStartWith("https://");
    expect(preset.count, preset.id).toBeGreaterThan(0);
  }
  expect(page.providers[0]).toMatchObject({ id: "openai", protocol: "responses", route: "direct" });
  expect(page.providers.find((x: { id: string }) => x.id === "github-copilot")).toMatchObject({
    route: "opencode",
    url: null,
  });
  const details = await w.run(
    "providers",
    "catalog",
    "--provider",
    "deepseek",
    "--search",
    "flash",
  );
  expect(details.providers[0].models[0].context).toBeGreaterThan(0);
  const local = await w.run(
    "providers",
    "set",
    "personal",
    "--preset",
    "ollama",
    "--model",
    "unit",
    "--default",
  );
  expect(local.url).toBe("http://127.0.0.1:11434/v1");
  await w.run(
    "providers",
    "set",
    "old",
    "--url",
    "http://127.0.0.1:8989/v1",
    "--model",
    "original",
  );
  const other = await w.run("providers", "set", "work", "--preset", "gemini");
  expect(other.protocol).toBe("gemini");
  await expect(w.run("providers", "set", "unknown", "--preset", "github-copilot")).rejects.toThrow(
    "OpenCode",
  );
  await expect(w.run("providers", "set", "claude", "--preset", "openai")).rejects.toThrow(
    "reserved",
  );
  await w.restart();
  const profiles = await w.run("providers", "list");
  expect(profiles.defaultProvider).toBe("personal");
  expect(profiles.providers.find((x: { id: string }) => x.id === "old")).toMatchObject({
    protocol: "chat",
    model: "original",
  });
}, 15000);

for (const protocol of ["gemini", "responses", "anthropic", "chat"] as const) {
  test(`${protocol} handles streaming answers, model lists, enrichment and incomplete streams`, async () => {
    await using w = await workspace();
    let which = "normal";
    const paths: string[] = [];
    const prompts: string[] = [];
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (which === "auth") return new Response("untrusted detail", { status: 401 });
        if (url.pathname === "/v1/models") {
          if (protocol === "gemini")
            return Response.json({
              models: [
                { name: "models/unit", supportedGenerationMethods: ["generateContent"] },
                { name: "models/embed", supportedGenerationMethods: ["embedContent"] },
              ],
            });
          return Response.json({ data: [{ id: "unit" }] });
        }
        paths.push(url.pathname);
        const body = await req.json();
        const prompt = body.input ?? body.messages?.[0].content ?? body.contents?.[0].parts[0].text;
        prompts.push(prompt);
        if (protocol === "anthropic" && req.headers.get("anthropic-version") !== "2023-06-01")
          return new Response("", { status: 400 });
        if (protocol === "responses" && body.store !== false)
          return new Response("", { status: 400 });
        const streaming =
          protocol === "gemini" ? url.searchParams.get("alt") === "sse" : body.stream;
        if (!streaming) {
          const text = toolReply(prompt) ?? JSON.stringify({ values: { City: "Paris" } });
          return Response.json(
            {
              gemini: { candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] },
              responses: {
                output: [{ content: [{ type: "output_text", text }] }],
                status: "completed",
              },
              anthropic: { content: [{ type: "text", text }], stop_reason: "end_turn" },
              chat: { choices: [{ message: { content: text }, finish_reason: "stop" }] },
            }[protocol],
          );
        }
        const text = toolReply(prompt) ?? "Готово ✓";
        const start = {
          responses: { type: "response.output_text.delta", delta: text },
          anthropic: { type: "content_block_delta", delta: { type: "text_delta", text } },
          gemini: {
            candidates: [{ content: { parts: [{ thought: true, text: "hidden" }, { text }] } }],
          },
          chat: { choices: [{ delta: { content: text } }] },
        }[protocol];
        const done = {
          responses: { type: "response.completed", response: { usage: { output_tokens: 5 } } },
          anthropic: { type: "message_stop" },
          gemini: { candidates: [{ finishReason: "STOP" }] },
          chat: { choices: [{ finish_reason: "stop" }] },
        }[protocol];
        const wire = [start, ...(which === "cut" ? [] : [done])]
          .map((item) => `event: item\r\ndata: ${JSON.stringify(item)}\r\n\r\n`)
          .join("");
        const bytes = new TextEncoder().encode(wire);
        return new Response(
          new ReadableStream({
            start(ctrl) {
              for (let i = 0; i < bytes.length; i += 5) ctrl.enqueue(bytes.slice(i, i + 5));
              ctrl.close();
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });
    try {
      const csv = w.file("demo.csv", "Name\nAda\n");
      await w.run(
        "providers",
        "set",
        "unit",
        "--protocol",
        protocol,
        "--url",
        `http://127.0.0.1:${api.port}/v1`,
        "--model",
        "unit",
        "--default",
      );
      expect(await w.run("providers", "models", "unit")).toEqual(["unit"]);
      const result = await w.run("ask", "Read", "--file", csv);
      expect(result.result.answer).toBe("Готово ✓");
      const job = await w.run("job", result.id);
      expect(job.events.some((e: { type: string }) => e.type === "delta")).toBe(true);
      expect(paths[0]).toBe(
        `/v1/${{ responses: "responses", anthropic: "messages", gemini: "models/unit:streamGenerateContent", chat: "chat/completions" }[protocol]}`,
      );
      await w.run("enrich", csv, "--fields", "City");
      expect((await w.run("proposals", "list"))[0].preview[1].after).toBe("Paris");
      expect(prompts.every((s) => s.includes("Ada"))).toBe(true);
      await verifyToolFlow(w, "unit");
      expect(prompts.join(" ")).not.toContain("never shared");
      which = "cut";
      await expect(w.run("ask", "Again", "--file", csv)).rejects.toThrow("interrupted");
      which = "auth";
      await expect(w.run("providers", "check", "unit")).rejects.toThrow("authentication failed");
    } finally {
      api.stop(true);
    }
  }, 16000);
}

test("endpoint and model changes isolate history and invalidate pending approvals", async () => {
  await using w = await workspace();
  using first = endpoint(() => "Only for the first model");
  using second = endpoint(() => "Second");
  const file = w.file("notes.txt", "Shared document");
  await w.run("providers", "set", "work", "--model", "unit", "--url", first.url, "--default");
  const { thread } = await w.run("ask", "First question", "--file", file);
  const again = (...options: string[]) =>
    w.run("ask", "Next question", "--file", file, "--thread", thread, ...options);
  await again();
  expect(first.prompts[1]).toContain("Only for the first model");
  await again("--model", "second");
  expect(first.prompts[2]).not.toContain("Only for the first model");
  await w.configure("servers", [
    { name: "local", command: cli, args: ["mcp", "serve", "--root", w.home], enabled: true },
  ]);
  const call = await w.run(
    "mcp",
    "call",
    "local",
    "rowbin_ask",
    "--arguments",
    JSON.stringify({ path: "notes.txt", prompt: "Read this" }),
  );
  await w.run("approve", call.id, call.approval.id);
  const nested = (await w.status(call.id, "completed")).result;
  const job = await w.status(nested.id, "waiting");
  const review = job.events.find((e: { type: string }) => e.type === "approval");
  expect(job.request.model).toBe("unit");
  await w.run("providers", "set", "work", "--url", second.url);
  await w.run("approve", nested.id, review.id);
  expect((await w.status(nested.id, "failed")).result.error).toContain("connection changed");
  await expect(w.run("resume", nested.id)).rejects.toThrow("connection changed");
  expect(second.prompts).toHaveLength(0);
  await again();
  expect(second.prompts[0]).not.toContain("Only for the first model");
}, 20000);
