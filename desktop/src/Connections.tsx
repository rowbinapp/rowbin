import { ArrowRight, Bot, FolderOpen, Plug, Unplug } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { asError, chooseFolder, copyText, rpc } from "./bridge";
import type { Workbench } from "./workbench";
import "./connections.css";

export function Welcome({ wb }: { wb: Workbench }) {
  const [show, set] = useState(() => !localStorage.getItem("rowbinSetup"));
  const close = () => {
    localStorage.setItem("rowbinSetup", "seen");
    set(false);
  };
  return (
    <div className="connections-home">
      {show && !wb.recent.length && !wb.settings?.defaultProvider ? (
        <Setup wb={wb} dismiss={close} />
      ) : (
        <>
          <button type="button" className="link" onClick={() => wb.configure("setup")}>
            Connection setup
          </button>
          <button type="button" className="link" onClick={() => wb.configure("access")}>
            Connect MCP client
          </button>
        </>
      )}
    </div>
  );
}
export function Setup({ wb, dismiss }: { wb: Workbench; dismiss?: () => void }) {
  function go(page?: "providers" | "access") {
    dismiss?.();
    wb.configure(page);
  }
  return (
    <div className="connect-start">
      <div className="rb-row">
        <strong>Set up Rowbin</strong>
        <div className="spacer" />
        {dismiss && (
          <button className="link" type="button" onClick={() => go()}>
            Continue offline
          </button>
        )}
      </div>
      <button type="button" className="connect-mcp" onClick={() => go("access")}>
        <Plug />
        <span>
          <strong>Connect MCP client</strong>
          <small>Share a folder or project with Codex, Claude Code or another client.</small>
        </span>
        <ArrowRight />
      </button>
      <button type="button" onClick={() => go("providers")}>
        <Bot />
        <span>
          <strong>Connect AI</strong>
          <small>Optional for running AI actions inside Rowbin.</small>
        </span>
        <ArrowRight />
      </button>
      <p>
        Each connection is optional. A client can work with files without an AI account in Rowbin.
      </p>
    </div>
  );
}
const labels: Record<string, string> = {
  read: "Read, search, SQL and OCR",
  history: "View history",
  propose: "Propose edits",
  edit: "Edit and keep versions",
  create: "Create files and folders",
  export: "Export and copy",
  replace: "Replace originals",
  move: "Move and rename files",
  trash: "Move files to Trash",
  restore: "Restore and pin versions",
  inference: "Use AI and enrichment",
  projectRead: "Read project data",
  projectWrite: "Change records and layouts",
  commands: "Run selected commands",
  servers: "Use selected MCP servers",
};
type Policy = Record<string, string>;
type Client = "codex" | "claude" | "custom";
const names = { codex: "Codex", claude: "Claude Code", custom: "Other MCP client" };
type Draft = {
  id?: string;
  name?: string;
  version?: string;
  client: Client;
  root: string;
  policy: Policy;
  projects: string[];
  commands: string[];
  servers: string[];
};
export type Share = Draft & {
  id: string;
  name: string;
  selected: Record<string, Record<string, string>>;
  config: { command: string; args: string[] };
};
export type List = { items: Share[]; defaults: Policy };
type Entry = { created: number; tool: string; client: string; path?: string; result: string };

function snippet(s: Share) {
  if (s.client === "custom") return JSON.stringify({ mcpServers: { [s.name]: s.config } }, null, 2);
  const prefix =
    s.client === "codex" ? "codex mcp add " : "claude mcp add --scope user --transport stdio ";
  const quoted = `'${s.config.command.replaceAll("'", "'\\''")}'`;
  return `${prefix + s.name} -- ${quoted} ${s.config.args.join(" ")}`;
}
export function Access({ wb }: { wb: Workbench }) {
  const [list, update] = useState<List>();
  const [draft, edit] = useState<Draft>();
  const [review, showReview] = useState(false);
  const [busy, working] = useState(false);
  const [message, notify] = useState("");
  const [error, fail] = useState("");
  const [log, history] = useState<Entry[]>([]);
  const [verified, mark] = useState("");
  const load = useCallback(async () => {
    const [data, events] = await Promise.all([rpc<List>("shareList"), rpc<Entry[]>("shareLog")]);
    update(data);
    history(events);
  }, []);
  useEffect(() => {
    void load().catch((e) => fail(asError(e)));
  }, [load]);
  async function run(task: () => Promise<void>) {
    working(true);
    fail("");
    notify("");
    try {
      await task();
    } catch (e) {
      fail(asError(e));
    } finally {
      working(false);
    }
  }
  function begin(s?: Share) {
    if (!list) return;
    mark("");
    notify("");
    fail("");
    showReview(false);
    edit({
      client: s?.client ?? "codex",
      root: s?.root ?? wb.directory,
      policy: s?.policy ?? list.defaults,
      id: s?.id,
      name: s?.name,
      version: s?.version,
      projects: s?.projects ?? [],
      commands: Object.keys(s?.selected.commands ?? {}),
      servers: Object.keys(s?.selected.servers ?? {}),
    });
  }
  async function verify(s: Share, install: boolean) {
    mark("");
    const res = await rpc<{ tools: number }>(install ? "shareInstall" : "shareVerify", {
      id: s.id,
    });
    mark(s.id);
    notify(
      names[s.client] +
        " · " +
        res.tools +
        " tools verified. " +
        (s.client === "custom"
          ? "Copy the configuration into your client."
          : "Start a new client session.") +
        " Try “List the files shared through Rowbin.”",
    );
  }
  const errorBox = error && (
    <p role="alert" className="form-error">
      {error}
    </p>
  );
  if (draft) {
    const toggle = (key: "projects" | "commands" | "servers", id: string) =>
      edit({
        ...draft,
        [key]: draft[key].includes(id) ? draft[key].filter((n) => n !== id) : [...draft[key], id],
      });
    return (
      <div className="access-editor">
        <h3>{review ? "Review access" : draft.id ? "Edit permissions" : "Share a folder"}</h3>
        <p>
          {review
            ? "The client will see working copies and local versions in this folder. These controls apply to Rowbin tools only."
            : "Select a client and a folder. Ask pauses the operation until you review it in Agent Activity."}
        </p>
        <fieldset disabled={busy || review}>
          <label>
            Client
            <select
              disabled={!!draft.id}
              value={draft.client}
              onChange={(e) => edit({ ...draft, client: e.target.value as Client })}
            >
              {Object.entries(names).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <button
            disabled={!!draft.id}
            type="button"
            className="rb-btn"
            onClick={() =>
              run(async () => {
                const root = await chooseFolder();
                if (root) edit({ ...draft, root, projects: [] });
              })
            }
          >
            <FolderOpen size={14} />
            Choose folder
          </button>
          <code>{draft.root || "No folder selected"}</code>
          {!!wb.projects.list.length && (
            <div className="allow-list">
              <strong>Include projects</strong>
              <p>All source folders of a selected project must be inside the shared folder.</p>
              {wb.projects.list.map((pr) => (
                <label key={pr.id}>
                  <input
                    type="checkbox"
                    checked={draft.projects.includes(pr.id)}
                    onChange={() => toggle("projects", pr.id)}
                  />
                  {pr.name}
                </label>
              ))}
              <p>Every folder in a selected project must be inside this share.</p>
            </div>
          )}
          <strong>Permissions</strong>
          {Object.entries(labels).map(([key, label]) => {
            const group = key === "servers" || key === "commands" ? key : null;
            if (key.startsWith("project") && !draft.projects.length) return null;
            return (
              <div key={key} className="policy">
                <label>
                  {label}
                  <select
                    value={draft.policy[key]}
                    onChange={(e) =>
                      edit({ ...draft, policy: { ...draft.policy, [key]: e.target.value } })
                    }
                  >
                    {["deny", "ask", "allow"].map((v) => (
                      <option key={v} value={v}>
                        {v[0].toUpperCase() + v.slice(1)}
                      </option>
                    ))}
                  </select>
                </label>
                {group && draft.policy[key] !== "deny" && (
                  <div className="allow-list">
                    <p>
                      Only checked integrations are available. They may access data outside this
                      folder and receive client arguments.
                    </p>
                    {wb.settings?.[group]
                      ?.filter((t) => t.enabled)
                      .map((t) => (
                        <label key={t.name}>
                          <input
                            type="checkbox"
                            checked={draft[group].includes(t.name)}
                            onChange={() => toggle(group, t.name)}
                          />
                          {t.name}
                        </label>
                      ))}
                  </div>
                )}
              </div>
            );
          })}
        </fieldset>
        {review && draft.client !== "custom" && !draft.id && (
          <p>
            Install a user-level stdio server in {names[draft.client]}. It will be available across
            that client's projects until revoked.
          </p>
        )}
        {errorBox}
        <div className="rb-row access-actions">
          <button
            type="button"
            className="rb-btn"
            disabled={busy}
            onClick={() => {
              if (review) showReview(false);
              else edit(undefined);
              fail("");
            }}
          >
            {review ? "Back" : "Cancel"}
          </button>
          <div className="spacer" />
          <button
            disabled={busy || !draft.root}
            type="button"
            className="rb-btn primary"
            onClick={() =>
              run(async () => {
                if (!review) {
                  showReview(true);
                  document.querySelector(".preferences section")?.scrollTo(0, 0);
                  return;
                }
                const saved = await rpc<Share>("shareSave", draft);
                edit(undefined);
                await load();
                if (draft.id)
                  notify("Permissions saved. Restart the client to refresh its tool list.");
                else await verify(saved, draft.client !== "custom");
              })
            }
          >
            {busy
              ? "Working…"
              : !review
                ? "Review access"
                : draft.id
                  ? "Save changes"
                  : draft.client === "custom"
                    ? "Create connection"
                    : "Install and verify"}
          </button>
        </div>
      </div>
    );
  }
  return (
    <>
      <div className="rb-row">
        <h3>MCP access</h3>
        <div className="spacer" />
        <button
          disabled={busy || !list}
          className="rb-btn primary"
          type="button"
          onClick={() => begin()}
        >
          Share folder
        </button>
      </div>
      <p>
        Connect an agent to Rowbin on this computer. You can revoke access even when the client is
        offline.
      </p>
      {errorBox}
      {message && <p role="status">{message}</p>}
      {list?.items.map((s) => (
        <div className="provider" key={s.id}>
          <div className="rb-row">
            <Plug size={15} />
            <strong>{names[s.client]}</strong>
            <span className="tag">{s.id === verified ? "Verified" : "Access enabled"}</span>
          </div>
          <code>{s.root}</code>
          <div className="rb-row account-row">
            <button type="button" className="rb-btn" disabled={busy} onClick={() => begin(s)}>
              Permissions
            </button>
            <button
              type="button"
              className="rb-btn"
              disabled={busy}
              onClick={() => run(() => verify(s, false))}
            >
              Verify
            </button>
            {s.client !== "custom" && (
              <button
                type="button"
                className="rb-btn"
                disabled={busy}
                onClick={() => run(() => verify(s, true))}
              >
                Install
              </button>
            )}
            <div className="spacer" />
            <button
              type="button"
              className="link"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  if (
                    (await wb.decide(
                      "Revoke access?",
                      names[s.client] +
                        " will lose access to " +
                        s.root +
                        ". Running jobs will stop.",
                      ["Cancel", "Revoke"],
                    )) !== "Revoke"
                  )
                    return;
                  const result = await rpc<{ removed: boolean }>("shareRemove", { id: s.id });
                  notify(
                    result.removed
                      ? "Revoked and removed."
                      : "Access revoked. Remove " +
                          s.name +
                          " from your client if it is still listed.",
                  );
                  await load();
                })
              }
            >
              <Unplug size={13} /> Revoke
            </button>
          </div>
          <details className="mcp-notes">
            <summary>Manual setup</summary>
            <pre>{snippet(s)}</pre>
            <button
              type="button"
              className="link"
              onClick={() =>
                run(async () => {
                  await copyText(snippet(s));
                  notify("Copied");
                })
              }
            >
              Copy configuration
            </button>
          </details>
        </div>
      ))}
      {!!log.length && (
        <details className="mcp-notes">
          <summary>Recent MCP activity</summary>
          {log.map((e, i) => (
            <p key={String(e.created) + String(i)}>
              {new Date(e.created).toLocaleString()} · {e.client} · {e.tool} · {e.result}
              <br />
              {e.path}
            </p>
          ))}
        </details>
      )}
    </>
  );
}
