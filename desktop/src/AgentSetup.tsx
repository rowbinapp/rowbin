import {
  Asterisk,
  Bot,
  Boxes,
  ChevronLeft,
  CircleCheck,
  Cloud,
  CodeXml,
  Copy,
  FolderOpen,
  Monitor,
  Orbit,
  Pi,
  Plug,
  RefreshCw,
  SquareTerminal,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Agent, type Client, names, restart } from "./agentClients";
import { asError, chooseFolder, copyText, rpc } from "./bridge";
import type { List, Share } from "./Connections";
import { Permissions, type Scope, Summary } from "./Permissions";
import type { Workbench } from "./workbench";
import "./agentSetup.css";

const prompts = {
  documents: "List the documents in my shared folder and summarize the first one. Cite the source.",
  invoices:
    "Inspect the invoices in my shared folder. List suppliers and totals by currency and flag anything that needs review.",
  analysis:
    "Find the first table in my shared folder, describe its columns and check for missing values.",
  coordination:
    "List shared documents and summarize any deadlines. Cite the files where you found them.",
  general: "List the files shared through Rowbin and tell me what I can do with them.",
};
const icons = {
  codex: Cloud,
  claude: SquareTerminal,
  "claude-desktop": Asterisk,
  grok: Orbit,
  antigravity: Boxes,
  opencode: CodeXml,
  pi: Pi,
  vscode: CodeXml,
  cursor: Monitor,
  zed: Monitor,
  windsurf: Monitor,
  kimi: SquareTerminal,
  hermes: Bot,
  gemini: SquareTerminal,
  custom: Plug,
};
function Badge({ id }: { id: Client }) {
  const Icon = icons[id];
  return (
    <span className={`agent-badge ${id}`}>
      <Icon size={18} aria-hidden="true" />
    </span>
  );
}
function CopyButton({ text, label }: { text: string; label: string }) {
  const [status, set] = useState("");
  return (
    <>
      <button
        type="button"
        className="rb-btn"
        onClick={async () => {
          try {
            await copyText(text);
            set("Copied");
          } catch {
            set("Select the text to copy it manually.");
          }
        }}
      >
        <Copy size={13} />
        {label}
      </button>{" "}
      <span role="status">{status}</span>
    </>
  );
}
export function ManualSetup({ share, expanded = false }: { share: Share; expanded?: boolean }) {
  if (!share.instructions)
    return <p>Restart Rowbin with the updated CLI to load manual setup instructions.</p>;
  const { guide, snippet } = share.instructions;
  return (
    <details open={expanded} className="mcp-notes">
      <summary>Manual setup</summary>
      <p>{guide}</p>
      <textarea
        className="agent-snippet"
        aria-label={`Configuration for ${names[share.client]}`}
        value={snippet}
        readOnly
        rows={5}
      />
      <CopyButton text={snippet} label="Copy configuration" />
      <p>{restart[share.client]}</p>
    </details>
  );
}

type Result = { share: Share; registered: boolean; tools: number };
type Outcome = { result: Result } | { error: string } | "working";
type Stage = "choose" | "review" | "results";
export function AgentSetup({
  wb,
  close,
  initialRoot = "",
  otherTypes = false,
  selectionRoots,
  project,
  back,
}: {
  wb: Workbench;
  close: () => void;
  initialRoot?: string;
  otherTypes?: boolean;
  selectionRoots?: string[];
  project?: string;
  back?: () => void;
}) {
  const [stage, show] = useState<Stage>("choose");
  const [agents, setAgents] = useState<Agent[]>([]);
  const [chosen, setChosen] = useState<Client[]>([]);
  const [draft, edit] = useState<Scope>();
  const [list, update] = useState<List>();
  const [error, fail] = useState("");
  const [loading, wait] = useState(true);
  const [picking, setPicking] = useState(false);
  const [outcomes, record] = useState<Partial<Record<Client, Outcome>>>({});
  const panel = useRef<HTMLDivElement>(null);
  const discover = useCallback(async () => {
    wait(true);
    fail("");
    try {
      const [found, shares] = await Promise.all([
        rpc<Agent[]>("shareClients"),
        rpc<List>("shareList"),
      ]);
      setAgents(found);
      update(shares);
      edit(
        (prev) =>
          prev ?? {
            root: initialRoot,
            otherFiles: false,
            policy: shares.defaults,
            commands: [],
            servers: [],
            projects: [],
          },
      );
      setChosen((prev) => prev.filter((id) => found.some((a) => a.id === id)));
    } catch (e) {
      fail(asError(e));
    } finally {
      wait(false);
    }
  }, [initialRoot]);
  useEffect(() => {
    void discover();
  }, [discover]);
  useEffect(() => {
    panel.current?.parentElement?.scrollTo(0, 0);
    if (stage === "choose") panel.current?.querySelector(".agent-list")?.scrollTo(0, 0);
    panel.current?.querySelector<HTMLElement>("h1,h3")?.focus({ preventScroll: true });
  }, [stage]);
  const selected = agents.filter((a) => chosen.includes(a.id));
  const detected = agents.filter((a) => a.cli || a.desktop || a.settings);
  const others = agents.filter((a) => !a.cli && !a.desktop && !a.settings);
  const busy = Object.values(outcomes).includes("working");
  const duplicate = (id: Client, folder: string) =>
    id !== "custom" && list?.items.some((s) => s.client === id && s.root === folder);
  async function choose() {
    if (!draft) return;
    fail("");
    try {
      setPicking(true);
      const root = await chooseFolder();
      if (root) {
        edit((prev) => prev && { ...prev, root, projects: [] });
        setChosen((prev) => prev.filter((id) => !duplicate(id, root)));
      }
    } catch (e) {
      fail(asError(e));
    } finally {
      setPicking(false);
    }
  }
  async function connect(agent: Agent, manual = !agent.automatic) {
    if (!draft) return;
    const client = agent.id;
    const save = (value: Outcome) => record((prev) => ({ ...prev, [client]: value }));
    save("working");
    try {
      const result = await rpc<Result>("shareConnect", { ...draft, client, manual });
      if (result.registered) wb.verifiedShares.set(result.share.id, result.share.version);
      save({ result });
    } catch (e) {
      save({ error: asError(e) });
    }
  }
  function option({ id, cli, desktop, settings, automatic }: Agent) {
    const used = duplicate(id, draft?.root ?? "");
    const source =
      desktop && cli
        ? "Desktop + CLI"
        : desktop
          ? "Desktop"
          : cli
            ? "CLI"
            : settings
              ? "User settings"
              : "";
    return (
      <label key={id} className="agent-choice">
        <input
          type="checkbox"
          aria-label={names[id]}
          disabled={used || loading}
          checked={chosen.includes(id)}
          onChange={() =>
            setChosen(chosen.includes(id) ? chosen.filter((k) => k !== id) : [...chosen, id])
          }
        />
        <Badge id={id} />
        <span>
          <strong>{names[id]}</strong>
          <small>
            {used
              ? "Already shared"
              : [source, automatic ? "Detected" : "Manual setup"].filter(Boolean).join(" · ")}
          </small>
        </span>
      </label>
    );
  }
  const title =
    stage === "choose"
      ? "Connect your AI agents"
      : stage === "review"
        ? "Review access"
        : busy
          ? "Connecting agents…"
          : "Agent connections";
  const success = selected.flatMap((a) => {
    const o = outcomes[a.id];
    return o && o !== "working" && "result" in o ? [o.result] : [];
  });
  const [promptClient, setPromptClient] = useState("");
  const promptShare = success.find((r) => r.share.id === promptClient)?.share ?? success[0]?.share;
  const example =
    "Use the Rowbin MCP connection " +
    (promptShare?.name ?? "") +
    ". " +
    prompts[wb.workspace.format] +
    " Leave files unchanged.";
  return (
    <div ref={panel} className={`${back ? "workspace-setup " : ""}agent-setup access-editor`}>
      {back ? (
        <>
          <div className="setup-step">Step 2 of 2 · Optional</div>
          <h1 tabIndex={-1}>{title}</h1>
        </>
      ) : (
        <h3 tabIndex={-1}>{title}</h3>
      )}
      {stage === "choose" && (
        <>
          <p>
            Let your agents work with Rowbin files through MCP. Choose what to share on this
            computer.
          </p>
          <div className="agent-columns">
            <div>
              <div className="rb-row agent-picker-heading">
                <strong>
                  {loading
                    ? "Checking this computer…"
                    : detected.length
                      ? "Detected on this computer"
                      : "Choose an agent"}
                </strong>
                <span className="spacer" />
                <button type="button" className="link" disabled={loading} onClick={discover}>
                  <RefreshCw size={12} /> Refresh detection
                </button>
              </div>
              {!!detected.length && <div className="agent-list">{detected.map(option)}</div>}
              {others.length > 0 && (
                <details className="agent-others" open={!detected.length}>
                  <summary>Other agents</summary>
                  <div className="agent-list">{others.map(option)}</div>
                </details>
              )}
            </div>
            {draft && (
              <div className="agent-scope">
                <strong>Shared folder</strong>
                <p>Includes supported files in subfolders and local drafts.</p>
                {otherTypes && !draft.otherFiles && (
                  <p>
                    To include this file type, enable <strong>Organize other file types</strong>{" "}
                    under Advanced permissions. This applies to the whole folder.
                  </p>
                )}
                {selectionRoots && selectionRoots.length > 1 && !project && (
                  <p>
                    These files are in different folders. Choose which folder to share. You can
                    connect another one later.
                  </p>
                )}
                {selectionRoots && list?.items.some((s) => s.root === draft.root) && (
                  <button
                    className="link"
                    type="button"
                    onClick={() => {
                      close();
                      wb.configure("access");
                    }}
                  >
                    Review existing connections
                  </button>
                )}
                <button type="button" className="rb-btn" disabled={picking} onClick={choose}>
                  <FolderOpen size={15} />
                  {draft.root ? "Change folder" : "Choose folder"}
                </button>
                {draft.root && <code>{draft.root}</code>}
                {project && initialRoot && draft.root === initialRoot && (
                  <label className="scope-project">
                    <input
                      type="checkbox"
                      checked={draft.projects.includes(project)}
                      onChange={(e) =>
                        edit({
                          ...draft,
                          projects: e.target.checked
                            ? [...draft.projects, project]
                            : draft.projects.filter((id) => id !== project),
                        })
                      }
                    />
                    Include project records and pages
                  </label>
                )}
                {project && !initialRoot && (
                  <p>
                    Choose a folder explicitly. Sharing project data requires a folder containing
                    all project roots. Local links stay private.
                  </p>
                )}
                <div className="agent-rules">
                  <strong>How agents can help</strong>
                  {draft.otherFiles ||
                  draft.projects.length > 0 ||
                  (list &&
                    Object.keys(list.defaults).some(
                      (k) => list.defaults[k] !== draft.policy[k],
                    )) ? (
                    <Summary draft={draft} wb={wb} />
                  ) : (
                    <>
                      <p>Read files, search, analyze data and propose changes.</p>
                      <p>
                        Approve edits and exports in Agent Activity. Commands and external tools are
                        blocked.
                      </p>
                    </>
                  )}
                </div>
                <details>
                  <summary>
                    Advanced permissions{wb.projects.list.length ? " and projects" : ""}
                  </summary>
                  <Permissions wb={wb} draft={draft} edit={edit} />
                </details>
              </div>
            )}
          </div>
        </>
      )}
      {stage === "review" && draft && (
        <>
          <p>
            These permissions apply to Rowbin tools. You can revoke each connection in MCP access.
          </p>
          <div className="review-agents">
            {selected.map((a) => (
              <div className="rb-row" key={a.id}>
                <Badge id={a.id} />
                <strong>{names[a.id]}</strong>
                <span className="spacer" />
                {a.automatic ? "Install for this user" : "Manual setup"}
              </div>
            ))}
          </div>
          <div className="agent-scope">
            <strong>Shared folder</strong>
            <code>{draft.root}</code>
            <Summary draft={draft} wb={wb} />
          </div>
          <p>
            Folder permissions include files excluded from projects. User-level registrations apply
            across the agent’s projects. Other apps can import these registrations and use the same
            access.
          </p>
        </>
      )}
      {stage === "results" && (
        <>
          <p>Manage permissions and revoke connections in Settings → MCP access.</p>
          <div aria-live="polite">
            {selected.map((a) => {
              const out = outcomes[a.id];
              return (
                <div className="agent-result" key={a.id}>
                  <div className="rb-row">
                    <Badge id={a.id} />
                    <strong>{names[a.id]}</strong>
                    <span className="spacer" />
                    {!out || out === "working" ? (
                      "Connecting…"
                    ) : "error" in out ? (
                      "Setup failed"
                    ) : out.result.registered ? (
                      <span className="success">
                        <CircleCheck size={13} /> Verified
                      </span>
                    ) : (
                      "Manual setup required"
                    )}
                  </div>
                  {out &&
                    out !== "working" &&
                    ("error" in out ? (
                      <>
                        <p role="alert" className="form-error">
                          {out.error}
                        </p>
                        <div className="rb-row">
                          <button
                            type="button"
                            className="rb-btn"
                            disabled={busy}
                            onClick={() => connect(a)}
                          >
                            Retry
                          </button>
                          {a.automatic && (
                            <button
                              type="button"
                              className="link"
                              disabled={busy}
                              onClick={() => connect(a, true)}
                            >
                              Set up manually
                            </button>
                          )}
                        </div>
                      </>
                    ) : (
                      <>
                        <p>
                          {out.result.tools} tools verified in Rowbin.{" "}
                          {out.result.registered && restart[a.id]}
                        </p>
                        {!out.result.registered && (
                          <ManualSetup share={out.result.share} expanded />
                        )}
                      </>
                    ))}
                </div>
              );
            })}
          </div>
          {promptShare && (
            <div className="agent-scope">
              {success.length === 1 ? (
                <strong>Try in {names[promptShare.client]}</strong>
              ) : (
                <label className="rb-row">
                  <strong>Try in</strong>
                  <select value={promptShare.id} onChange={(e) => setPromptClient(e.target.value)}>
                    {success.map(({ share }) => (
                      <option key={share.id} value={share.id}>
                        {names[share.client]}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <p>{example}</p>
              <CopyButton key={promptShare.id} label="Copy prompt" text={example} />
            </div>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <div className="setup-actions rb-row">
        {stage === "results" ? (
          <button className="rb-btn primary" type="button" disabled={busy} onClick={close}>
            {back ? "Start using Rowbin" : "Done"}
          </button>
        ) : stage === "review" ? (
          <>
            <button type="button" className="link" onClick={() => show("choose")}>
              <ChevronLeft size={14} /> Back
            </button>
            <span className="spacer" />
            <button
              type="button"
              className="rb-btn primary"
              onClick={() => {
                show("results");
                for (const a of selected) void connect(a);
              }}
            >
              Connect and verify
            </button>
          </>
        ) : (
          <>
            {back && (
              <button type="button" className="link" onClick={back}>
                <ChevronLeft size={14} /> Back
              </button>
            )}
            <span className="spacer" />
            <button type="button" className="link" onClick={close}>
              {back ? "Skip for now" : "Cancel"}
            </button>
            <button
              type="button"
              className="rb-btn primary"
              disabled={loading || picking || !selected.length || !draft?.root}
              onClick={() => show("review")}
            >
              Review access
            </button>
          </>
        )}
      </div>
    </div>
  );
}
