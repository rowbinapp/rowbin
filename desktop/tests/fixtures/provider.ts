// Executed as one of three stand-in provider CLIs. Reject calls that would
// delegate filesystem, MCP or command authorization to a nested agent.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { toolReply } from "./tool-flow";

const name = basename(import.meta.path, ".ts");
const args = Bun.argv.slice(2);
const print = (body: object) => console.log(JSON.stringify(body));
const flag = (key: string) => args[args.indexOf(key) + 1];
assert(!process.env.OPENAI_API_KEY);
assert(!process.env.ANTHROPIC_API_KEY);

if (args[0] === "login" || args[0] === "auth") {
  if (name === "codex") console.error("Logged in using ChatGPT");
  if (name === "claude") print({ loggedIn: true, authMethod: "claude.ai" });
  if (name === "opencode") print([{ connections: [{}] }]);
} else if (name === "claude") {
  assert(args.includes("-p"));
  assert(args.includes("--strict-mcp-config"));
  assert.equal(flag("--tools"), "");
  assert.equal(flag("--permission-prompts"), "none");
  assert.equal(flag("--model"), "unit");
  const input = await Bun.stdin.text();
  assert(input.includes("sample row"));
  print({ type: "stream_event", event: { delta: { text: "Received" } } });
  print({ type: "result", is_error: false, result: toolReply(input) ?? "Received from claude." });
} else {
  if (name === "opencode") {
    assert.deepEqual(args, ["acp"]);
    assert.equal(JSON.parse(readFileSync("opencode.json", "utf8")).permissions[0].effect, "deny");
  } else {
    assert.equal(flag("--forced-login-method"), "chatgpt");
    assert(args.includes("shell_tool") && args.includes("hooks"));
  }
  let asked = false;
  let response = "";
  for await (const line of console) {
    const { method, id, params, result } = JSON.parse(line);
    const reply = (data: object) => print({ jsonrpc: "2.0", id, result: data });
    if (method === "initialized") continue;
    if (method === "initialize") reply({});
    else if (method === "account/read")
      reply({ account: { type: "chatgpt", email: "test@example.invalid" } });
    else if (method === "model/list") reply({ data: [{ id: "unit" }] });
    else if (method === "config/read")
      reply({ config: { mcp_servers: { internal: { enabled: true } } } });
    else if (method === "thread/start") {
      assert.equal(params.model, "unit");
      assert.equal(params.sandbox, "read-only");
      assert.equal(params.ephemeral, true);
      assert.equal(params.config.mcp_servers.internal.enabled, false);
      reply({ thread: { id: "temporary" } });
    } else if (method === "turn/start") {
      assert(params.input[0].text.includes("sample row"));
      reply({});
      print({ method: "item/agentMessage/delta", params: { delta: "Received" } });
      print({
        method: "item/completed",
        params: {
          item: {
            type: "agentMessage",
            text: toolReply(params.input[0].text) ?? "Received from codex.",
          },
        },
      });
      print({ method: "turn/completed", params: { turn: { status: "completed" } } });
    } else if (method === "session/new") {
      assert.deepEqual(params.mcpServers, []);
      reply({
        sessionId: "session",
        configOptions: [
          {
            id: "choice",
            category: "model",
            options: [{ group: "Vendor", options: [{ value: "unit" }] }],
          },
        ],
      });
    } else if (method === "session/set_config_option") {
      assert.equal(params.configId, "choice");
      assert.equal(params.value, "unit");
      reply({});
    } else if (method === "session/prompt") {
      assert(params.prompt[0].text.includes("sample row"));
      asked = true;
      response = toolReply(params.prompt[0].text) ?? "Received from opencode.";
      print({ method: "session/request_permission", params: { sessionId: "session" }, id: 99 });
    } else if (id === 99 && asked) {
      assert.equal(result.outcome.outcome, "cancelled");
      print({
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { text: response },
          },
        },
      });
      print({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } });
    } else throw Error("Unexpected provider request");
  }
}
