import {
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Pencil,
  RotateCcw,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { amount } from "../Calculation";
import { IconButton, Loader, Modal } from "../ui";
import { useAction } from "./Configure";
import {
  type Candidate,
  display,
  type Evidence,
  type Project,
  type ProjectSpace,
  projectCall,
  useProjectData,
  type Value,
  workflowChange,
} from "./model";
import { FieldInput } from "./RecordDetail";

type Totals = Record<string, Record<string, number>>;
type Entry = {
  field: string;
  before: Value;
  value: Value;
  candidate?: Candidate;
  source: "current" | "suggestion" | "match" | "manual" | "correction";
  issue?: string;
};
type Row = {
  file: string;
  name: string;
  source?: Evidence;
  change: keyof typeof workflowChange;
  skip: boolean;
  unresolved: boolean;
  cells: Entry[];
};
type Review = {
  name: string;
  version: number;
  client?: string;
  rows: Row[];
  total: number;
  skipped: number;
  unresolved: number;
  firstIssue: number | null;
  previous: Totals;
  current: Totals;
  projected: Totals;
};
type Draft = { file: string; field: string; value: string };
type Props = { hub: ProjectSpace; project: Project; run: string };
const source = {
  current: "Reviewed",
  suggestion: "Suggested",
  match: "Spreadsheet",
  manual: "Manual",
  correction: "Correction",
};
function TotalsTable({ review, project }: { review: Review; project: Project }) {
  const rows = Object.entries(review.projected).flatMap(([field, totals]) =>
    [
      ...new Set([
        ...Object.keys(totals),
        ...Object.keys(review.current[field] ?? {}),
        ...Object.keys(review.previous[field] ?? {}),
      ]),
    ].map((currency) => ({
      field,
      currency,
      label: project.layout.fields.find((f) => f.id === field)?.label,
      previous: review.previous[field]?.[currency] ?? 0,
      current: review.current[field]?.[currency] ?? 0,
      projected: totals[currency] ?? 0,
    })),
  );
  if (!rows.length) return null;
  return (
    <div className="workflow-totals">
      <table>
        <thead>
          <tr>
            <th>Measure</th>
            <th>Last review</th>
            <th>Current view</th>
            <th>Projected</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.field + row.currency}>
              <th scope="row">
                {row.label} {row.currency}
              </th>
              <td>{amount(row.previous, row.currency)}</td>
              <td>{amount(row.current, row.currency)}</td>
              <td>
                <strong>{amount(row.projected, row.currency)}</strong>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!!review.unresolved && (
        <small>
          Correct the highlighted values or skip those documents. Projected totals exclude
          incomplete changes.
        </small>
      )}
    </div>
  );
}

export function WorkflowReview({ hub, project, run }: Props) {
  const action = useAction();
  const [offset, move] = useState(0);
  const [draft, edit] = useState<Draft>();
  const [toggling, toggle] = useState<string>();
  const [discarding, discard] = useState(false);
  const [refresh, refreshReview] = useState(0);
  const scope = { project: project.id, run };
  const page = { ...scope, offset, limit: 20 };
  const { data, error, replace } = useProjectData<Review>("workflow_review", page, refresh);
  const [seeking, seek] = useState(false);
  const firstIssue = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!seeking || !data) return;
    firstIssue.current?.focus({ preventScroll: true });
    firstIssue.current?.scrollIntoView({ block: "start" });
    seek(false);
  }, [data, seeking]);
  const latest = project.pending.find((item) => item.id === run)?.runVersion;
  const version = data?.version ?? latest;
  const stale = !!data && !!latest && latest > data.version;
  const busy = !!draft || action.pending || stale;
  async function change(
    file: string,
    patch: { skip?: boolean; values?: Record<string, string | null> },
  ) {
    if (patch.skip !== undefined) toggle(file);
    try {
      const updated = await projectCall<Review>("workflow_review", {
        ...page,
        version,
        changes: [{ file, ...patch }],
      });
      replace(updated);
      edit(undefined);
    } finally {
      toggle(undefined);
    }
    await hub.refresh(true);
  }
  async function apply() {
    await hub.flush();
    const result = await projectCall<{ view: string; applied: number; skipped: number }>(
      "workflow_apply",
      { ...scope, version, confirm: true },
    );
    await hub.navigate(project.id, "register", result.view);
    hub.wb.say(`${result.applied} applied · ${result.skipped} skipped`);
  }
  async function cancel() {
    await projectCall("workflow_review", { ...scope, version, discard: true });
    hub.close();
    await hub.refresh(true);
  }
  const selected = data ? data.total - data.skipped : 0;
  return (
    <Modal title={data ? `Review ${data.name}` : "Review workflow"} close={hub.close} wide>
      <div className="project-form workflow-review">
        {stale && (
          <div role="alert" className="rb-row">
            This review has changed. Check the latest suggestions before applying.
            <button
              className="link"
              type="button"
              onClick={() => {
                edit(undefined);
                refreshReview((n) => n + 1);
              }}
            >
              Reload review
            </button>
          </div>
        )}
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : !data ? (
          <Loader message="Checking source revisions…" />
        ) : (
          <>
            <div className="rb-row workflow-decision">
              <span>
                {selected} selected · {data.skipped} skipped
              </span>
              {data.client && <span>From {data.client}</span>}
              {data.firstIssue != null && (
                <button
                  className="rb-row link workflow-jump"
                  type="button"
                  disabled={busy}
                  title="Go to the first unresolved document"
                  onClick={() => {
                    if (data.firstIssue == null) return;
                    move(Math.floor(data.firstIssue / page.limit) * page.limit);
                    seek(true);
                  }}
                >
                  <CircleAlert size={14} /> {data.unresolved}{" "}
                  {data.unresolved === 1 ? "document needs" : "documents need"} attention
                </button>
              )}
              <div className="spacer" />
              <button
                type="button"
                className="link"
                onClick={() => hub.wb.copyLink({ kind: "review", project: project.id, id: run })}
              >
                Copy review link
              </button>
            </div>
            <TotalsTable review={data} project={project} />
            <div className="workflow-rows">
              {data.rows.map((row, i) => (
                <section
                  key={row.file}
                  aria-label={row.name}
                  className="workflow-record"
                  tabIndex={-1}
                  ref={offset + i === data.firstIssue ? firstIssue : undefined}
                >
                  <div className="rb-row workflow-document">
                    <h3>
                      {row.source ? (
                        <button
                          className="link workflow-document-name"
                          type="button"
                          aria-label={`Preview ${row.name}`}
                          onClick={() => row.source && hub.showEvidence(project.id, row.source)}
                        >
                          <BookOpen size={14} /> {row.name}
                        </button>
                      ) : (
                        row.name
                      )}
                    </h3>
                    <small>{workflowChange[row.change]}</small>
                    <div className="spacer" />
                    <label className="rb-row">
                      <input
                        type="checkbox"
                        checked={toggling === row.file ? !row.skip : row.skip}
                        disabled={busy}
                        aria-label={`Skip ${row.name}`}
                        onChange={() => action.act(() => change(row.file, { skip: !row.skip }))}
                      />{" "}
                      Skip
                    </label>
                  </div>
                  {!row.skip &&
                    row.cells.map((cell) => {
                      const field = project.layout.fields.find((f) => f.id === cell.field);
                      if (!field) return null;
                      const label = `${field.label} in ${row.name}`;
                      const evidence = cell.candidate?.evidence;
                      const editing = draft?.file === row.file && draft.field === cell.field;
                      return (
                        <div
                          className={`workflow-cell${cell.issue ? " needs-input" : ""}`}
                          key={field.id}
                        >
                          <div>{field.label}</div>
                          {editing ? (
                            <form
                              className="rb-row"
                              onSubmit={(e) => {
                                e.preventDefault();
                                if (draft.value.trim())
                                  void action.act(() =>
                                    change(row.file, { values: { [field.id]: draft.value } }),
                                  );
                              }}
                            >
                              <FieldInput
                                field={field}
                                value={draft.value}
                                change={(value) => edit({ ...draft, value })}
                              />
                              <button
                                className="rb-icon"
                                type="submit"
                                aria-label="Save correction"
                                title="Save correction"
                                disabled={action.pending || !draft.value.trim()}
                              >
                                <Check size={15} />
                              </button>
                              <IconButton
                                icon={X}
                                label="Cancel correction"
                                onClick={() => edit(undefined)}
                              />
                            </form>
                          ) : (
                            <div className="rb-row workflow-value">
                              <div>
                                {cell.before != null && cell.value !== cell.before && (
                                  <del>{display(cell.before)}</del>
                                )}
                                <strong>{display(cell.value) || "—"}</strong>
                                {cell.value != null && <small>{source[cell.source]}</small>}
                              </div>
                              <IconButton
                                label={`Edit ${label}`}
                                icon={Pencil}
                                disabled={busy}
                                onClick={() =>
                                  edit({
                                    file: row.file,
                                    field: cell.field,
                                    value: String(cell.value ?? cell.candidate?.value ?? ""),
                                  })
                                }
                              />
                              {cell.source === "correction" && (
                                <IconButton
                                  label={`Undo correction for ${label}`}
                                  icon={RotateCcw}
                                  disabled={busy}
                                  onClick={() =>
                                    action.act(() =>
                                      change(row.file, { values: { [field.id]: null } }),
                                    )
                                  }
                                />
                              )}
                            </div>
                          )}
                          <div>
                            {cell.issue && <p className="workflow-issue">{cell.issue}</p>}
                            {evidence && (
                              <button
                                type="button"
                                className="link workflow-quote"
                                onClick={() => hub.showEvidence(project.id, evidence)}
                              >
                                <BookOpen size={13} />
                                <span>
                                  {evidence.quote}{" "}
                                  <small>{evidence.cell ?? evidence.location}</small>
                                </span>
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                </section>
              ))}
            </div>
            {(!!offset || data.total > data.rows.length) && (
              <div className="rb-row">
                <IconButton
                  label="Previous documents"
                  icon={ChevronLeft}
                  disabled={busy || !offset}
                  onClick={() => move(Math.max(0, offset - 20))}
                />
                <span>
                  {offset + 1}–{offset + data.rows.length} of {data.total}
                </span>
                <IconButton
                  label="Next documents"
                  icon={ChevronRight}
                  disabled={busy || offset + data.rows.length >= data.total}
                  onClick={() => move(offset + data.rows.length)}
                />
              </div>
            )}
          </>
        )}
        {action.error}
        {discarding ? (
          <div className="modal-actions">
            <p>Discard these suggestions and corrections?</p>
            <button type="button" className="rb-btn" onClick={() => discard(false)}>
              Keep reviewing
            </button>
            <button
              type="button"
              className="rb-btn danger"
              disabled={action.pending}
              onClick={() => action.act(cancel)}
            >
              Discard run
            </button>
          </div>
        ) : (
          <div className="modal-actions">
            <button
              type="button"
              className="rb-btn danger"
              disabled={action.pending || !version || stale}
              onClick={() => discard(true)}
            >
              Discard
            </button>
            <button type="button" className="rb-btn" onClick={hub.close}>
              Close
            </button>
            {data && (
              <button
                type="button"
                className="rb-btn primary"
                disabled={busy || data.unresolved > 0}
                onClick={() => action.act(apply)}
              >
                {selected
                  ? `Apply ${selected} ${selected === 1 ? "change" : "changes"}`
                  : "Skip all documents"}
              </button>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
