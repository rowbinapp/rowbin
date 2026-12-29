import { createServer } from "node:http";

export async function localModel(respond?: (n: number, prompt: string) => object) {
  const prompts: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const prompt = body.messages[0].content as string;
    prompts.push(prompt);
    let answer: object;
    if (respond) answer = respond(prompts.length, prompt);
    else if (prompt.includes("Fill these fields:"))
      answer = { values: { Category: "High" }, sources: ["Revenue"] };
    else if (!prompt.includes("Previous action:"))
      answer = { action: "query", sql: "select sum(Sales) as total from data" };
    else if (!prompt.includes("pendingReview"))
      answer = {
        action: "propose",
        source: 1,
        changes: [{ type: "setCell", cell: "B2", value: "25" }],
      };
    else
      answer = {
        answer: "**Total sales** are 35. [1, page 3]",
        chart: { type: "bar", labels: ["March"], values: [35], title: "Revenue" },
      };
    const text = JSON.stringify(answer);
    if (body.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const content of [text.slice(0, 5), text.slice(5)])
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: text } }] }));
    }
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("Missing model address");
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    prompts,
    stop() {
      server.closeAllConnections();
      server.close();
    },
  };
}
