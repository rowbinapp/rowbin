import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  History,
  PenLine,
  RotateCcw,
  X,
} from "lucide-react";
import { useState } from "react";
import { asError } from "../bridge";
import { FileIcon, IconButton, Loader, Modal } from "../ui";
import { EvidencePane } from "./Evidence";
import {
  type Candidate,
  type Cell,
  display,
  type Field,
  type ProjectSpace,
  type RecordRow,
  type Rows,
  useProjectData,
} from "./model";
import { State } from "./Register";

export function FieldInput({
  field,
  value,
  change,
}: {
  field: Field;
  value: string;
  change: (v: string) => void;
}) {
  if (field.type === "select" || field.type === "checkbox")
    return (
      <select
        id="manual-value"
        aria-label={field.label}
        value={value}
        onChange={(e) => change(e.target.value)}
      >
        <option value="">No value</option>
        {field.type === "checkbox" ? (
          <>
            <option value="true">Yes</option>
            <option value="false">No</option>
          </>
        ) : (
          field.options?.map((o) => <option key={o}>{o}</option>)
        )}
      </select>
    );
  return (
    <input
      id="manual-value"
      aria-label={field.label}
      type={
        field.type === "date"
          ? "date"
          : ["number", "currency"].includes(field.type)
            ? "number"
            : "text"
      }
      step="any"
      value={value}
      onChange={(e) => change(e.target.value)}
    />
  );
}
export function CandidateValue({ candidate }: { candidate: Candidate }) {
  return (
    <div className="candidate-value">
      <div className="rb-row">
        <span className={`verification ${candidate.state}`}>
          {candidate.state === "verified" ? <Check size={13} /> : <CircleAlert size={13} />}
          {candidate.state === "verified" ? "Source matched" : candidate.state}
        </span>
        {candidate.partial && (
          <small title="Only part of this document was sent to the model">Excerpt</small>
        )}
      </div>
      <strong>{display(candidate.value) || "No value"}</strong>
      {candidate.reason && <p className="muted">{candidate.reason}</p>}
    </div>
  );
}
function Changes({ hub, row, field }: { hub: ProjectSpace; row: RecordRow; field: Field }) {
  const { data } = useProjectData<
    {
      seq: number;
      created: number;
      action: string;
      detail: { value?: string; after?: string; candidate?: Candidate };
    }[]
  >(
    "history",
    { project: hub.current?.id, file: row.id, field: field.id, limit: 12 },
    hub.current?.epoch,
  );
  return (
    <details className="previous-values">
      <summary>
        <History size={13} />
        Value history
      </summary>
      {data?.map((e) => (
        <div className="rb-row" key={e.seq}>
          <span>{e.action}</span>
          <span className="ellipsis">
            {display(e.detail.candidate?.value ?? e.detail.after ?? e.detail.value)}
          </span>
          <span className="spacer" />
          <time>{new Date(e.created).toLocaleString()}</time>
        </div>
      ))}
      {!data?.length && <p className="muted">No changes yet.</p>}
    </details>
  );
}
function Editor({
  hub,
  row,
  field,
  cell,
  reload,
}: {
  hub: ProjectSpace;
  row: RecordRow;
  field: Field;
  cell?: Cell;
  reload: () => void;
}) {
  const [error, fail] = useState("");
  const [busy, working] = useState(false);
  const proposal = cell?.proposed;
  const current = cell?.value ?? null;
  const [value, change] = useState(String(current ?? proposal?.value ?? ""));
  const [editing, edit] = useState(false);
  const [original, remember] = useState({ before: current, revision: row.revision });
  const ready = row.state === "ready";
  async function send(action: string, body: Record<string, unknown>) {
    working(true);
    fail("");
    try {
      await hub.status(action, body);
      edit(false);
      reload();
    } catch (e) {
      fail(asError(e));
    } finally {
      working(false);
    }
  }
  const identity = { file: row.id, revision: row.revision, field: field.id };
  const review = (decision: string) =>
    send("review", { decision, entries: [{ ...identity, run: proposal?.run }] });
  return (
    <div className="project-form cell-editor">
      <div className="rb-row">
        <h3>{field.label}</h3>
        <span className="field-kind">{field.type}</span>
      </div>
      {cell?.manual && (
        <p className="manual-tag">
          <PenLine size={13} />
          Manual correction takes priority
        </p>
      )}
      <div className="current-value">
        <small>{cell?.state === "stale" ? "Previous revision" : "Current value"}</small>
        <strong>{display(cell?.state === "stale" ? cell.accepted?.value : current) || "—"}</strong>
      </div>
      {proposal && (
        <div className="proposed-value">
          <small>
            Suggested {proposal.provider ? `by ${proposal.provider}` : "from the linked sheet"}
          </small>
          <CandidateValue candidate={proposal} />
          {ready && (
            <div className="rb-row">
              <button
                type="button"
                className="rb-btn"
                disabled={busy}
                onClick={() => review("reject")}
              >
                <X size={13} />
                Reject
              </button>
              <button
                type="button"
                className="rb-btn primary"
                disabled={busy || proposal.state !== "verified"}
                onClick={() => review("accept")}
              >
                <Check size={13} />
                Accept
              </button>
            </div>
          )}
        </div>
      )}
      {ready &&
        (editing ? (
          <form
            className="project-form"
            onSubmit={(e) => {
              e.preventDefault();
              void send("manual", { ...identity, ...original, value: value || null });
            }}
          >
            <label className="project-field" htmlFor="manual-value">
              Manual correction
              <FieldInput field={field} value={value} change={change} />
            </label>
            <div className="rb-row">
              <button type="button" className="rb-btn" onClick={() => edit(false)}>
                Cancel
              </button>
              <button className="rb-btn primary" type="submit" disabled={busy}>
                Save correction
              </button>
            </div>
          </form>
        ) : (
          <div className="rb-row">
            <button
              type="button"
              className="link rb-row"
              onClick={() => {
                remember({ before: current, revision: row.revision });
                change(String(current ?? proposal?.value ?? ""));
                edit(true);
              }}
            >
              <PenLine size={13} />
              Edit value
            </button>
            {cell?.manual && (
              <button
                type="button"
                disabled={busy}
                className="link rb-row"
                onClick={() => send("manual", { ...identity, before: current, reset: true })}
              >
                <RotateCcw size={13} />
                Use reviewed value
              </button>
            )}
          </div>
        ))}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <Changes hub={hub} row={row} field={field} />
    </div>
  );
}
export function RecordDetail({
  hub,
  file,
  field,
  files,
}: {
  hub: ProjectSpace;
  file: string;
  field?: string;
  files?: string[];
}) {
  const [selected, select] = useState(field);
  const [version, refresh] = useState(0);
  const project = hub.current;
  const { data, error } = useProjectData<Rows>(
    "records",
    { project: project?.id, file },
    version + (project?.epoch ?? 0),
  );
  const row = data?.items[0];
  const active = data?.fields.find((f) => f.id === selected) ?? data?.fields[0];
  const cell = active ? row?.cells[active.id] : undefined;
  const hit = cell?.proposed?.evidence ?? cell?.accepted?.evidence;
  const index = files ? files.indexOf(file) : -1;
  const step = (delta: number) => {
    if (!files || index < 0) return;
    const next = files[index + delta];
    if (next) hub.open({ type: "record", file: next, field: active?.id, files });
  };
  return (
    <Modal title="Record details" close={hub.close} wide>
      {error ? (
        <p role="alert">{error}</p>
      ) : !data ? (
        <Loader />
      ) : !row || !project ? (
        <p>Document unavailable.</p>
      ) : (
        <>
          <div className="record-name rb-row">
            <FileIcon kind={row.kind} size={20} />
            <strong className="ellipsis" title={row.path}>
              {row.name}
            </strong>
            <State row={row} />
            <span className="spacer" />
            {files && files.length > 1 && index >= 0 && (
              <div className="rb-row">
                <IconButton
                  icon={ChevronLeft}
                  label="Previous record"
                  disabled={index <= 0}
                  onClick={() => step(-1)}
                />
                <small className="muted">
                  {index + 1} of {files.length}
                </small>
                <IconButton
                  icon={ChevronRight}
                  label="Next record"
                  disabled={index >= files.length - 1}
                  onClick={() => step(1)}
                />
              </div>
            )}
            <button
              className="rb-btn"
              type="button"
              disabled={row.state === "missing"}
              onClick={() => hub.wb.run(() => hub.openFile(row.path))}
            >
              Open file <ArrowUpRight size={14} />
            </button>
          </div>
          {row.error && (
            <p role="alert" className="form-error">
              {row.error}
            </p>
          )}
          {!!data.fields.length && (
            <div className="record-fields">
              {data.fields.map((f) => {
                const c = row.cells[f.id];
                return (
                  <button
                    type="button"
                    key={f.id}
                    aria-pressed={active?.id === f.id}
                    onClick={() => select(f.id)}
                  >
                    <span className="ellipsis">{f.label}</span>
                    <strong className="ellipsis">{display(c?.value) || "—"}</strong>
                    {c?.proposed && (
                      <>
                        <ArrowRight size={12} />
                        <span className="ellipsis">
                          {display(c.proposed.value) || c.proposed.state}
                        </span>
                      </>
                    )}
                    <ChevronRight size={14} />
                  </button>
                );
              })}
            </div>
          )}
          {active ? (
            <div className="record-detail">
              <Editor
                hub={hub}
                row={row}
                field={active}
                cell={cell}
                reload={() => refresh((n) => n + 1)}
                key={`${row.id}:${active.id}`}
              />
              {hit ? (
                <EvidencePane hub={hub} project={project.id} hit={hit} />
              ) : (
                <div className="project-empty">
                  <p>
                    {cell?.manual
                      ? "This value was entered manually."
                      : "No matching quote or cell."}
                  </p>
                  {hub.wb.features.register && row.state === "ready" && active.type !== "link" && (
                    <button
                      type="button"
                      className="link"
                      onClick={() =>
                        hub.open({ type: "extract", files: [row.id], fields: [active] })
                      }
                    >
                      Preview this field
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : (
            hub.wb.features.register && (
              <div className="project-empty">
                <h3>No fields yet</h3>
                <p>Choose the information you want to collect from this document.</p>
                <button
                  type="button"
                  disabled={row.state !== "ready"}
                  className="rb-btn"
                  onClick={() => hub.open({ type: "extract", files: [file] })}
                >
                  Extract fields
                </button>
              </div>
            )
          )}
        </>
      )}
    </Modal>
  );
}
