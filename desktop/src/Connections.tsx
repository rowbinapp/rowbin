import { ArrowRight, Bot, Plug, Unplug } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { AgentSetup, ManualSetup } from "./AgentSetup";
import { type Client, clientName, connectionStatus, names, restart } from "./agentClients";
import { asError, rpc } from "./bridge";
import { Permissions, type Scope } from "./Permissions";
import type { Workbench } from "./workbench";
import "./connections.css";

export function Welcome({ wb }: { wb: Workbench }) {
  return (
    <div className="connections-home">
      {wb.settings?.workspaceFeatures?.onboarded === false && (
        <button
          className="link"
          type="button"
          onClick={() => {
            wb.setupStep = "workspace";
            wb.notify();
          }}
        >
          Setup guide
        </button>
      )}
      <button type="button" className="link" onClick={() => wb.configure("features")}>
        Customize workspace
      </button>
      <button type="button" className="link" onClick={() => wb.configure("setup")}>
        Connection setup
      </button>
      <button type="button" className="link" onClick={() => wb.configure("access")}>
        Connect MCP client
      </button>
    </div>
  );
}
export function Setup({ wb }: { wb: Workbench }) {
  return (
    <div className="connect-start">
      <div className="rb-row">
        <strong>Connect Rowbin</strong>
        <div className="spacer" />
        <button className="link" type="button" onClick={() => wb.configure()}>
          Continue offline
        </button>
      </div>
      <button type="button" className="connect-mcp" onClick={() => wb.configure("access")}>
        <Plug />
        <span>
          <strong>Connect MCP client</strong>
          <small>Share a folder or project with Codex, Claude Code or another client.</small>
        </span>
        <ArrowRight />
      </button>
      <button type="button" onClick={() => wb.configure("providers")}>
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
type Draft = Scope & { id: string; name: string; version: string; client: Client };
export type Share = Omit<Draft, "commands" | "servers"> & {
  manual?: boolean;
  selected: Record<string, Record<string, string>>;
  config: { command: string; args: string[] };
  instructions?: { guide: string; snippet: string };
};
export type List = { items: Share[]; defaults: Scope["policy"] };
type Entry = { created: number; tool: string; client: string; path?: string; result: string };

export function Access({ wb }: { wb: Workbench }) {
  const [list, update] = useState<List>();
  const [adding, add] = useState(false);
  const [draft, edit] = useState<Draft>();
  const [review, showReview] = useState(false);
  const [busy, working] = useState(false);
  const [message, notify] = useState("");
  const [error, fail] = useState("");
  const [log, history] = useState<Entry[]>([]);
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
  function begin(s: Share) {
    if (!list) return;
    notify("");
    fail("");
    showReview(false);
    edit({
      client: s.client,
      root: s.root,
      otherFiles: s.otherFiles,
      policy: s.policy,
      id: s.id,
      name: s.name,
      version: s.version,
      projects: s.projects,
      commands: Object.keys(s.selected.commands ?? {}),
      servers: Object.keys(s.selected.servers ?? {}),
    });
  }
  async function verify(s: Share, install: boolean) {
    wb.verifiedShares.delete(s.id);
    const res = await rpc<{ tools: number; registered: boolean }>(
      install ? "shareInstall" : "shareVerify",
      {
        id: s.id,
        version: s.version,
      },
    );
    if (res.registered) wb.verifiedShares.set(s.id, s.version);
    notify(
      names[s.client] +
        " · " +
        res.tools +
        " tools verified. " +
        (res.registered ? restart[s.client] : "Finish manual setup in your client."),
    );
  }
  if (adding)
    return (
      <AgentSetup
        wb={wb}
        close={() => {
          add(false);
          void run(load);
        }}
      />
    );
  const errorBox = error && (
    <p role="alert" className="form-error">
      {error}
    </p>
  );
  if (draft) {
    return (
      <div className="access-editor">
        <h3>{review ? "Review access" : "Edit permissions"}</h3>
        <p>
          {names[draft.client]} · {draft.root}
        </p>
        <p>
          {review
            ? "Saving changes stops this connection’s jobs and discards its draft charts."
            : "Ask pauses the operation until you review it in Agent Activity."}
        </p>
        <Permissions
          wb={wb}
          draft={draft}
          edit={(scope) => edit({ ...draft, ...scope })}
          disabled={busy || review}
        />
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
                await rpc("shareSave", draft);
                edit(undefined);
                await load();
                notify(`Permissions saved. ${restart[draft.client]}`);
              })
            }
          >
            {busy ? "Working…" : review ? "Save changes" : "Review access"}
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
          onClick={() => add(true)}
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
            <span className="tag">{connectionStatus(s, wb.verifiedShares)}</span>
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
            {!s.manual && s.client !== "custom" && (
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
                  const result = await rpc<{ removed: boolean }>("shareRemove", {
                    id: s.id,
                    version: s.version,
                  });
                  wb.verifiedShares.delete(s.id);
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
          <ManualSetup share={s} />
        </div>
      ))}
      {!!log.length && (
        <details className="mcp-notes">
          <summary>Recent MCP activity</summary>
          {log.map((e, i) => (
            <p key={String(e.created) + String(i)}>
              {new Date(e.created).toLocaleString()} · {clientName(e.client)} · {e.tool} ·{" "}
              {e.result}
              <br />
              {e.path}
            </p>
          ))}
        </details>
      )}
    </>
  );
}
