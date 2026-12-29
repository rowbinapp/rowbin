import { Plug, Terminal } from "lucide-react";
import { useState } from "react";
import { asError, rpc } from "./bridge";
import { Modal } from "./ui";
import type { Workbench } from "./workbench";

type Tool = { name: string; description?: string; inputSchema?: Record<string, unknown> };
type Props = { wb: Workbench; close: () => void; show: (id: string) => void };

export function ToolRequest({ wb, close, show }: Props) {
  const commands = wb.settings?.commands?.filter((c) => c.enabled) ?? [];
  const servers = wb.settings?.servers?.filter((c) => c.enabled) ?? [];
  const [command, choose] = useState(commands.length > 0 || !servers.length);
  const [name, select] = useState("");
  const [tools, list] = useState<Tool[]>();
  const [tool, method] = useState("");
  const [args, setArgs] = useState("");
  const [json, input] = useState("{}");
  const [busy, work] = useState(false);
  const [error, fail] = useState("");
  const options = command ? commands : servers;
  const selected = options.find((item) => item.name === name) ?? options[0];
  const detail = tools?.find((item) => item.name === tool);
  const page = command ? "commands" : "servers";
  function reset(name: string) {
    select(name);
    list(undefined);
    method("");
    setArgs("");
    input("{}");
    fail("");
  }
  async function discover() {
    work(true);
    fail("");
    try {
      const items = await rpc<Tool[]>("discover", { name: selected.name });
      list(items);
      method(items[0]?.name ?? "");
    } catch (e) {
      fail(asError(e));
    } finally {
      work(false);
    }
  }
  async function launch() {
    work(true);
    fail("");
    try {
      const params = command ? {} : JSON.parse(json);
      if (!params || Array.isArray(params) || typeof params !== "object")
        throw Error("Enter a JSON object for the tool arguments.");
      const request = command
        ? { mode: "command", name: selected.name, args: args ? args.split("\n") : [] }
        : { mode: "tool", server: selected.name, tool, arguments: params };
      const job = await rpc<{ id: string }>("start", request);
      show(job.id);
    } catch (e) {
      fail(asError(e));
    } finally {
      work(false);
    }
  }
  return (
    <Modal title="Run a tool" close={close}>
      <form
        className="rb-form tool-request"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && selected && (command || tool)) void launch();
        }}
      >
        <div className="segmented">
          <button
            type="button"
            disabled={busy}
            aria-pressed={command}
            onClick={() => {
              choose(true);
              reset("");
            }}
          >
            <Terminal size={14} />
            Command
          </button>
          <button
            type="button"
            disabled={busy}
            aria-pressed={!command}
            onClick={() => {
              choose(false);
              reset("");
            }}
          >
            <Plug size={14} />
            MCP server
          </button>
        </div>
        {selected ? (
          <>
            <label>
              {command ? "Command" : "Server"}
              <select disabled={busy} value={selected.name} onChange={(e) => reset(e.target.value)}>
                {options.map((item) => (
                  <option key={item.name}>{item.name}</option>
                ))}
              </select>
            </label>
            <div className="tool-target">
              <code>{selected.command || selected.url}</code>
              {selected.description && <p>{selected.description}</p>}
            </div>
            {command ? (
              <label>
                Additional arguments · one per line
                <textarea
                  rows={4}
                  spellCheck={false}
                  value={args}
                  onChange={(e) => setArgs(e.target.value)}
                />
              </label>
            ) : (
              <>
                <div className="rb-row">
                  <button type="button" className="rb-btn" disabled={busy} onClick={discover}>
                    Discover tools
                  </button>
                  <p>
                    {selected.command ? "Starts the configured process." : "Contacts the server."}
                  </p>
                </div>
                {tools?.length === 0 && <p>No tools found on this server.</p>}
                {tools?.length ? (
                  <label>
                    Tool
                    <select
                      disabled={busy}
                      value={tool}
                      onChange={(e) => {
                        method(e.target.value);
                        input("{}");
                      }}
                    >
                      {tools.map((t) => (
                        <option key={t.name}>{t.name}</option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <label>
                    Tool name
                    <input
                      placeholder="Discover tools or enter an exact name"
                      value={tool}
                      onChange={(e) => method(e.target.value)}
                    />
                  </label>
                )}
                {detail?.description && <p>{detail.description}</p>}
                {detail?.inputSchema && (
                  <details>
                    <summary>Argument schema</summary>
                    <pre>{JSON.stringify(detail.inputSchema, null, 2)}</pre>
                  </details>
                )}
                <label>
                  JSON arguments
                  <textarea
                    spellCheck={false}
                    rows={4}
                    value={json}
                    onChange={(e) => input(e.target.value)}
                  />
                </label>
              </>
            )}
            <p>You’ll review the full request before it runs. The result stays in Activity.</p>
          </>
        ) : (
          <p>
            No enabled {command ? "commands" : "MCP servers"}. Add one in Settings to get started.
          </p>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button
            type="button"
            className="link"
            onClick={() => {
              close();
              wb.configure(page);
            }}
          >
            Manage {command ? "commands" : "servers"}
          </button>
          <div className="spacer" />
          <button type="button" className="rb-btn" onClick={close}>
            Cancel
          </button>
          <button
            type="submit"
            className="rb-btn primary"
            disabled={busy || !selected || (!command && !tool.trim())}
          >
            Review request
          </button>
        </div>
      </form>
    </Modal>
  );
}
