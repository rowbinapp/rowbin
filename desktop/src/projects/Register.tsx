import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  BookmarkPlus,
  Check,
  ChevronLeft,
  ChevronRight,
  Columns3,
  Database,
  Download,
  Ellipsis,
  FileSearch,
  Filter,
  Inbox,
  Link2,
  PenLine,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
  Table2,
  X,
} from "lucide-react";
import { Fragment, useState } from "react";
import { destination } from "../bridge";
import { amount } from "../Calculation";
import { FileIcon, IconButton, Loader } from "../ui";
import { Types } from "./Evidence";
import {
  all,
  type Cell,
  columns,
  display,
  type Project,
  type ProjectSpace,
  type RecordRow,
  type Rows,
  useProjectData,
  type View,
} from "./model";

const status: Record<string, string> = {
  ready: "Reviewed",
  review: "For review",
  new: "New",
  stale: "Changed",
  missing: "Missing",
  conflict: "Conflict",
  error: "Error",
};
export function State({ row }: { row: RecordRow }) {
  return (
    <span title={row.error ?? status[row.status]} className={`row-state ${row.status}`}>
      {status[row.status] ?? row.status}
    </span>
  );
}
const text = (r: RecordRow, id: string) =>
  id === "document"
    ? r.name
    : id === "kind"
      ? r.kind.toUpperCase()
      : id === "status"
        ? status[r.status]
        : display(r.cells[id]?.value);
function CellValue({ cell }: { cell?: Cell }) {
  if (!cell) return <span className="empty-cell">—</span>;
  const suggestion = cell.proposed;
  if (cell.manual)
    return (
      <>
        <PenLine size={11} />
        <span className="ellipsis">{display(cell.value) || "—"}</span>
        {suggestion && <span className="proposal-dot" title="New suggestion" />}
      </>
    );
  if (suggestion) {
    return (
      <>
        <span className={`proposal-dot ${suggestion.state}`} title={suggestion.state} />
        <span className="ellipsis">{display(suggestion.value) || suggestion.state}</span>
      </>
    );
  }
  if (cell.state === "stale")
    return <s className="ellipsis">{display(cell.accepted?.value) || "—"}</s>;
  return <span className="ellipsis">{display(cell.value) || "—"}</span>;
}
function Proposals({ hub, project }: { hub: ProjectSpace; project: Project }) {
  if (!project.pending.length) return null;
  return (
    <div className="project-pending">
      <h3>Suggestions</h3>
      {project.pending.map((plan) => (
        <button
          type="button"
          className="plan-list-item"
          key={plan.id}
          onClick={() => hub.open({ type: "plan", id: plan.id })}
        >
          {plan.kind === "extract" ? <Sparkles size={15} /> : <Inbox size={15} />}
          <strong className="ellipsis">{plan.title}</strong>
          <small>{new Date(plan.created).toLocaleDateString()}</small>
          <ChevronRight size={14} />
        </button>
      ))}
    </div>
  );
}
function Actions({
  hub,
  project,
  records,
  epoch,
  clear,
}: {
  hub: ProjectSpace;
  project: Project;
  records: RecordRow[];
  epoch: number;
  clear: () => void;
}) {
  const eligible = records.filter((r) => r.state === "ready");
  const missing = records.filter((r) => r.state === "missing");
  const count = eligible.reduce(
    (n, r) => n + Object.values(r.cells).filter((c) => c.proposed).length,
    0,
  );
  const verified = eligible.reduce(
    (n, r) => n + Object.values(r.cells).filter((c) => c.proposed?.state === "verified").length,
    0,
  );
  const decision = (decision: string) =>
    hub.wb.run(async () => {
      const forget = decision === "forget";
      if (
        forget &&
        (await hub.wb.decide(
          "Forget missing files?",
          "This removes the missing records and their saved values.",
          ["Cancel", "Forget"],
        )) !== "Forget"
      )
        return;
      const entries = (forget ? missing : eligible).map((r) => ({
        file: r.id,
        revision: r.revision,
      }));
      const data = await hub.call<{ reviewed: number; unverified: number }>("review", {
        epoch,
        entries,
        decision,
      });
      clear();
      await hub.refresh(true);
      hub.wb.say(
        data.unverified
          ? `${data.reviewed} accepted · ${data.unverified} still need review`
          : `${data.reviewed} reviewed`,
      );
    });
  return (
    <div className="register-actions">
      <span>{records.length} selected</span>
      {hub.wb.features.register && !!eligible.length && (
        <button
          type="button"
          className="rb-btn"
          onClick={() =>
            hub.open({
              type: "extract",
              files: eligible.map((r) => r.id),
              fields: project.layout.fields.filter((f) => f.type !== "link"),
            })
          }
        >
          <Sparkles size={13} />
          Extract selected
        </button>
      )}
      {count > 0 ? (
        <>
          <button type="button" className="rb-btn" onClick={() => decision("reject")}>
            Reject {count}
          </button>
          <button
            type="button"
            className="rb-btn primary"
            disabled={!verified}
            onClick={() => decision("accept")}
          >
            <Check size={13} />
            Accept {verified} matched
          </button>
        </>
      ) : (
        !!eligible.length && (
          <button type="button" className="rb-btn" onClick={() => decision("dismiss")}>
            Mark reviewed
          </button>
        )
      )}
      {!!missing.length && (
        <button type="button" className="rb-btn danger" onClick={() => decision("forget")}>
          Forget missing
        </button>
      )}
      <div className="spacer" />
      <IconButton label="Clear selection" icon={X} onClick={clear} />
    </div>
  );
}
export function Register({
  hub,
  project,
  embed,
}: {
  hub: ProjectSpace;
  project: Project;
  embed?: string;
}) {
  const { filter = "", kind = "", sort, desc } = embed ? {} : hub.registerOptions;
  const [offset, move] = useState(0);
  const [selected, choose] = useState<string[]>([]);
  const documents = !embed && hub.page === "documents";
  const review = !embed && hub.page === "review";
  const limit = embed ? 6 : 75;
  const base = embed
    ? (project.layout.views.find((v) => v.id === embed) ?? all)
    : documents || review
      ? all
      : hub.activeView;
  const view: View = sort ? { ...base, sort, desc } : base;
  const params = {
    project: project.id,
    view,
    review,
    filter: filter || undefined,
    kind: kind || undefined,
  };
  const { data, error } = useProjectData<Rows>(
    "records",
    { ...params, offset, limit, summaries: !review && !documents },
    project.epoch,
    filter ? 100 : 0,
  );
  const visible = columns(documents ? [] : project.layout.fields).filter(
    (c) => !view.hidden?.includes(c.id),
  );
  const rows = data?.items ?? [];
  const records = rows.filter((r) => selected.includes(r.id));
  function reset() {
    choose([]);
    move(0);
  }
  function changeSort(id: string) {
    if (embed) return;
    reset();
    hub.setRegisterOptions({ sort: id, desc: view.sort === id && !view.desc });
  }
  async function exportData(format: "csv" | "xlsx") {
    const dest = await destination(format, `${project.name} - ${view.name}.${format}`);
    if (!dest) return;
    const result = await hub.call<{ rows: number }>("export", { ...params, destination: dest });
    hub.wb.say(`Exported ${result.rows} reviewed records to ${dest}`);
  }
  const open = (row: RecordRow, field?: string) =>
    hub.open({ type: "record", file: row.id, field, files: rows.map((item) => item.id) });
  const openFile = (row: RecordRow) => hub.wb.run(() => hub.openFile(row.path));
  const viewChooser = (
    <select
      aria-label="Register view"
      value={base.id}
      onChange={(e) => hub.go(project.id, "register", e.target.value)}
    >
      {[all, ...project.layout.views].map((v) => (
        <option key={v.id} value={v.id}>
          {v.name}
        </option>
      ))}
    </select>
  );
  const inspect = (value?: string, review = false) =>
    hub.wb.showCalculation({
      op: "project",
      review,
      title: value
        ? (project.layout.fields.find((f) => f.id === value)?.label ?? value)
        : "Record count",
      params: {
        ...params,
        view: base.id,
        value,
        projectVersion: data?.version,
        epoch: data?.epoch,
      },
    });
  const empty = !data?.total && !filter && !kind;
  return (
    <div className={`register ${embed ? "embedded" : ""}`}>
      {review && <Proposals hub={hub} project={project} />}
      {embed ? (
        <div className="rb-row embed-header">
          <Table2 size={15} />
          <strong className="ellipsis">{view.name}</strong>
          <span className="muted">{data?.total ?? ""}</span>
          <div className="spacer" />
          {hub.wb.features.register && (
            <button
              type="button"
              className="link rb-row"
              onClick={() => hub.go(project.id, "register", view.id)}
            >
              Open register <ArrowUpRight size={14} />
            </button>
          )}
        </div>
      ) : (
        <>
          {hub.wb.features.register && !review && !documents && !project.layout.fields.length && (
            <div className="register-intro rb-row">
              <Columns3 size={18} />
              <span>
                Turn each document into a record. Extract fields from a prompt or add your own.
              </span>
              <div className="spacer" />
              <button type="button" className="rb-btn" onClick={() => hub.open({ type: "field" })}>
                <Plus size={13} />
                Add field
              </button>
            </div>
          )}
          <div className="register-tools project-form">
            {hub.wb.features.register && !documents && !review && (
              <>
                {viewChooser}
                <button
                  type="button"
                  className="rb-btn"
                  onClick={() => hub.open({ type: "view", view, edit: view.id !== "all" })}
                >
                  <Filter size={13} />
                  {view.id === "all" ? "Filter & group" : "Edit view"}
                </button>
                <IconButton
                  label="Save as new view"
                  icon={Plus}
                  onClick={() => hub.open({ type: "view", view })}
                />
                {!!project.layout.fields.length && (
                  <button
                    type="button"
                    className="rb-btn"
                    onClick={() => hub.open({ type: "workflows", create: true })}
                  >
                    <BookmarkPlus size={14} /> Save as workflow
                  </button>
                )}
              </>
            )}
            {review && <strong>Document updates</strong>}
            <div className="spacer" />
            <label className="rb-search">
              <Search size={14} />
              <input
                aria-label="Filter records"
                value={filter}
                onChange={(e) => {
                  reset();
                  hub.setRegisterOptions({ filter: e.target.value || undefined });
                }}
                placeholder="Filter records"
              />
            </label>
            <Types
              value={kind}
              change={(v) => {
                reset();
                hub.setRegisterOptions({ kind: v || undefined });
              }}
            />
            {hub.wb.features.register && !review && !documents && (
              <>
                {hub.wb.features.sql && (
                  <button type="button" className="rb-btn" onClick={() => hub.wb.launch("sql")}>
                    <Database size={14} />
                    SQL
                  </button>
                )}
                <label className="register-export" title="Export current view">
                  <Download size={15} />
                  <select
                    aria-label="Export register"
                    value=""
                    onChange={(e) => {
                      const format = e.target.value;
                      if (format === "csv" || format === "xlsx")
                        void hub.wb.run(() => exportData(format));
                    }}
                  >
                    <option value="" disabled>
                      Export
                    </option>
                    <option value="csv">CSV</option>
                    <option value="xlsx">XLSX</option>
                  </select>
                </label>
              </>
            )}
          </div>
          {data && !!records.length && (
            <Actions
              hub={hub}
              project={project}
              records={records}
              epoch={data.epoch}
              clear={() => choose([])}
            />
          )}
        </>
      )}
      {data && !documents && !review && (
        <div className="register-sums">
          <button type="button" title="Show calculation" onClick={() => inspect()}>
            Count{" "}
            <strong>
              {(data.count ?? data.total).toLocaleString()}
              {data.pending ? ` of ${((data.count ?? 0) + data.pending).toLocaleString()}` : ""}
            </strong>
          </button>
          {visible.map((f) => {
            const sums = data.sums?.[f.id];
            if (!sums) return null;
            const pending = Object.entries(data.pendingSums?.[f.id] ?? {});
            return (
              <Fragment key={f.id}>
                <button type="button" title="Show calculation" onClick={() => inspect(f.id)}>
                  {f.label}{" "}
                  <strong>
                    {Object.entries(sums)
                      .map(([unit, n]) => amount(n, unit))
                      .join(" · ") || "—"}
                  </strong>
                </button>
                {pending.length > 0 && (
                  <button
                    type="button"
                    className="calc-alert"
                    title={f.label}
                    onClick={() => inspect(f.id, true)}
                  >
                    {pending.map(([unit, n]) => amount(n, unit)).join(" · ")} awaiting review
                  </button>
                )}
              </Fragment>
            );
          })}
        </div>
      )}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : !data ? (
        <Loader message="Reading records…" />
      ) : !rows.length ? (
        <div className="project-empty">
          {review ? <Inbox size={25} /> : <FileSearch size={25} />}
          <h3>
            {review && empty
              ? "No pending document updates"
              : project.state === "indexing"
                ? "Indexing files…"
                : empty && !project.files
                  ? "No documents yet"
                  : "No matching records"}
          </h3>
          {!project.files ? <p>Add supported files to your project folders.</p> : null}
          {offset > 0 && (
            <button className="link" type="button" onClick={reset}>
              First page
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="register-viewport">
            <table
              className="project-table"
              aria-label={documents ? "Project documents" : review ? "Document updates" : view.name}
            >
              <thead>
                <tr>
                  {!embed && (
                    <th className="row-check">
                      <input
                        aria-label="Select all visible records"
                        type="checkbox"
                        checked={records.length === rows.length}
                        onChange={(e) => choose(e.target.checked ? rows.map((r) => r.id) : [])}
                      />
                    </th>
                  )}
                  {visible.map((c) => {
                    const field = project.layout.fields.find((f) => f.id === c.id);
                    return (
                      <th
                        key={c.id}
                        className={c.id === "document" ? "document-name" : ""}
                        aria-sort={
                          view.sort === c.id ? (view.desc ? "descending" : "ascending") : undefined
                        }
                      >
                        <div className="rb-row">
                          {embed ? (
                            <span className="ellipsis">{c.label}</span>
                          ) : (
                            <button
                              type="button"
                              className="rb-row sort-column"
                              title={`Sort by ${c.label}`}
                              onClick={() => changeSort(c.id)}
                            >
                              {field?.type === "link" && <Link2 size={12} />}
                              <span className="ellipsis">{c.label}</span>
                              {view.sort === c.id ? (
                                view.desc ? (
                                  <ArrowDown size={12} />
                                ) : (
                                  <ArrowUp size={12} />
                                )
                              ) : null}
                            </button>
                          )}
                          {hub.wb.features.register && field && !embed && (
                            <IconButton
                              label={`Edit field ${field.label}`}
                              icon={Ellipsis}
                              onClick={() => hub.open({ type: "field", field })}
                            />
                          )}
                        </div>
                      </th>
                    );
                  })}
                  {documents ? (
                    <>
                      <th>Sections</th>
                      <th>Location</th>
                    </>
                  ) : hub.wb.features.register && !embed && !review ? (
                    <th>
                      <button
                        type="button"
                        className="rb-row"
                        onClick={() => hub.open({ type: "field" })}
                      >
                        <Plus size={14} />
                        Field
                      </button>
                    </th>
                  ) : null}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const group = view.group ? text(r, view.group) : "";
                  const nextGroup =
                    view.group && (i === 0 || text(rows[i - 1], view.group) !== group);
                  return (
                    <Fragment key={r.id}>
                      {nextGroup && (
                        <tr className="group-caption">
                          <th
                            colSpan={
                              visible.length +
                              (embed ? 0 : review || !hub.wb.features.register ? 1 : 2)
                            }
                          >
                            {group || "Unassigned"}
                          </th>
                        </tr>
                      )}
                      <tr className={selected.includes(r.id) ? "checked" : ""}>
                        {!embed && (
                          <td className="row-check">
                            <input
                              type="checkbox"
                              aria-label={`Select ${r.name}`}
                              checked={selected.includes(r.id)}
                              onChange={(e) =>
                                choose(
                                  e.target.checked
                                    ? [...selected, r.id]
                                    : selected.filter((id) => id !== r.id),
                                )
                              }
                            />
                          </td>
                        )}
                        {visible.map((c) => (
                          <td className={c.id === "document" ? "document-name" : ""} key={c.id}>
                            {c.id === "document" ? (
                              <div className="rb-row">
                                <button
                                  type="button"
                                  className="rb-row row-title"
                                  title={r.path}
                                  onClick={() =>
                                    documents && r.state === "ready" ? openFile(r) : open(r)
                                  }
                                >
                                  <FileIcon kind={r.kind} />
                                  <span className="ellipsis">{r.name}</span>
                                  {r.reference && <Link2 size={13} aria-label="Reference table" />}
                                </button>
                                {!embed && (
                                  <IconButton
                                    icon={documents ? SlidersHorizontal : ArrowUpRight}
                                    label={documents ? `Details for ${r.name}` : `Open ${r.name}`}
                                    disabled={!documents && r.state === "missing"}
                                    onClick={() => (documents ? open(r) : openFile(r))}
                                  />
                                )}
                              </div>
                            ) : c.id === "status" ? (
                              <button
                                type="button"
                                className="status-button"
                                onClick={() => open(r)}
                              >
                                <State row={r} />
                              </button>
                            ) : c.id === "kind" ? (
                              <span className="file-kind">{r.kind.toUpperCase()}</span>
                            ) : (
                              <button
                                type="button"
                                className="rb-row register-value"
                                title={`${r.name} · ${c.label}`}
                                onClick={() => open(r, c.id)}
                              >
                                <CellValue cell={r.cells[c.id]} />
                              </button>
                            )}
                          </td>
                        ))}
                        {documents ? (
                          <>
                            <td>{r.count}</td>
                            <td title={r.error || r.path}>
                              <span className="path-label ellipsis">{r.error || r.path}</span>
                            </td>
                          </>
                        ) : hub.wb.features.register && !embed && !review ? (
                          <td />
                        ) : null}
                      </tr>
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          {!embed && (
            <div className="register-footer rb-row muted">
              {offset + 1}–{offset + rows.length} of {data.total}{" "}
              {documents ? "documents" : "records"}
              <div className="spacer" />
              {project.layout.fields.length > 0 && !documents && (
                <span className="rb-row">
                  <i className="proposal-dot" />
                  Suggested · excluded from exports
                </span>
              )}
              <IconButton
                label="Previous records"
                icon={ChevronLeft}
                disabled={!offset}
                onClick={() => {
                  choose([]);
                  move(Math.max(0, offset - limit));
                }}
              />
              <IconButton
                label="Next records"
                icon={ChevronRight}
                disabled={offset + rows.length >= data.total}
                onClick={() => {
                  choose([]);
                  move(offset + rows.length);
                }}
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}
