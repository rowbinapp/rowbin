import { ArrowRight, BookOpen, Check, CircleAlert, FileText, Play, Sparkles } from "lucide-react";
import { useState } from "react";
import { type JobSummary, rpc } from "../bridge";
import { Markdown } from "../Markdown";
import { Loader, Modal } from "../ui";
import { useAction } from "./Configure";
import {
  type Block,
  columns,
  display,
  type Field,
  type FieldType,
  fieldTypes,
  filterOperators,
  type Plan,
  type Project,
  type ProjectSpace,
  type Rows,
  useProjectData,
  type View,
} from "./model";
import { CandidateValue } from "./RecordDetail";

type ExtractProps = {
  hub: ProjectSpace;
  project: Project;
  files?: string[];
  view?: string;
  changedOnly?: boolean;
  prompt?: string;
  fields?: Field[];
  previous?: Plan;
};
export function Extract({
  hub,
  project,
  files,
  view,
  fields,
  prompt,
  changedOnly,
  previous,
}: ExtractProps) {
  const { settings } = hub.wb;
  const choices = settings?.providers.filter((p) => p.available) ?? [];
  const [provider, choose] = useState(
    choices.find((p) => p.id === (previous?.provider ?? settings?.defaultProvider))?.id ??
      choices[0]?.id ??
      "",
  );
  const current = choices.find((p) => p.id === provider);
  const [model, override] = useState(
    previous?.provider === provider ? (previous?.model ?? "") : "",
  );
  const [goal, write] = useState(prompt ?? "");
  const [selection, select] = useState(
    fields
      ?.filter((f) => f.type !== "link")
      .slice(0, 20)
      .map((f) => f.id) ?? [],
  );
  const [changed, limit] = useState(!!changedOnly);
  const [enrich, context] = useState(previous?.enrich === true);
  const { act, pending, error } = useAction();
  const schema = project.layout.fields.filter((f) => f.type !== "link");
  const [drafts, revise] = useState(() =>
    (fields ?? []).filter((f) => f.type !== "link" && !schema.some((s) => s.id === f.id)),
  );
  const options = [...schema, ...drafts];
  function reviseField(id: string, patch: Partial<Field>) {
    revise((current) => current.map((field) => (field.id === id ? { ...field, ...patch } : field)));
  }
  const selected = options.filter((f) => selection.includes(f.id));
  const scope = files
    ? `${files.length} selected`
    : (project.layout.views.find((v) => v.id === view)?.name ?? "All ready documents");
  async function start() {
    await hub.flush();
    const job = await rpc<JobSummary>("start", {
      mode: enrich ? "projectEnrich" : "projectExtract",
      prompt: goal.trim(),
      project: project.id,
      provider,
      model: model.trim() || current?.model,
      fields: selected.length
        ? selected.map((field) => ({
            ...field,
            label: field.label.trim(),
            instruction: field.instruction?.trim() || undefined,
            options:
              field.type === "select"
                ? field.options?.map((s) => s.trim()).filter(Boolean)
                : undefined,
          }))
        : undefined,
      files,
      view,
      changedOnly: changed,
      revises: previous?.plan,
    });
    hub.open({ type: "job", id: job.id });
  }
  return (
    <Modal title="Extract fields" close={hub.close}>
      <form
        className="project-form"
        onSubmit={(e) => {
          e.preventDefault();
          void act(start);
        }}
      >
        <div className="rb-row project-scope">
          <FileText size={15} />
          <strong className="ellipsis">{project.name}</strong> · {scope}
        </div>
        <label className="project-field">
          What should each record contain?
          <textarea
            rows={4}
            placeholder="For each invoice, find the supplier, invoice number, total and due date."
            value={goal}
            onChange={(e) => write(e.target.value)}
          />
        </label>
        {!!options.length && (
          <fieldset className="field-choices">
            <legend>Use these fields</legend>
            {options.map((f) => (
              <label className="rb-row" key={f.id}>
                <input
                  type="checkbox"
                  checked={selection.includes(f.id)}
                  disabled={!selection.includes(f.id) && selected.length >= 20}
                  onChange={(e) =>
                    select(
                      e.target.checked
                        ? [...selection, f.id]
                        : selection.filter((id) => id !== f.id),
                    )
                  }
                />
                {f.label}
              </label>
            ))}
            <small>
              {selected.length
                ? `${selected.length} of 20 fields selected for this run.`
                : "Leave unchecked to suggest columns from the prompt."}
            </small>
          </fieldset>
        )}
        {drafts.length > 0 && (
          <details className="project-options">
            <summary>Edit proposed fields</summary>
            {drafts.map((field, i) => (
              <div key={field.id} className="field-revision">
                <div className="form-grid">
                  <label className="project-field">
                    Field {i + 1} name
                    <input
                      value={field.label}
                      required={selection.includes(field.id)}
                      onChange={(event) => reviseField(field.id, { label: event.target.value })}
                    />
                  </label>
                  <label className="project-field">
                    Field {i + 1} type
                    <select
                      value={field.type}
                      onChange={(event) =>
                        reviseField(field.id, { type: event.target.value as FieldType })
                      }
                    >
                      {Object.entries(fieldTypes)
                        .filter(([type]) => type !== "link")
                        .map(([type, label]) => (
                          <option key={type} value={type}>
                            {label}
                          </option>
                        ))}
                    </select>
                  </label>
                </div>
                {field.type === "select" && (
                  <label className="project-field">
                    Choices, separated by commas
                    <input
                      value={field.options?.join(",") ?? ""}
                      required={selection.includes(field.id)}
                      onChange={(event) =>
                        reviseField(field.id, { options: event.target.value.split(",") })
                      }
                    />
                  </label>
                )}
                <label className="project-field">
                  Field {i + 1} instructions
                  <input
                    value={field.instruction ?? ""}
                    placeholder="What should the agent look for?"
                    onChange={(event) => reviseField(field.id, { instruction: event.target.value })}
                  />
                </label>
              </div>
            ))}
          </details>
        )}
        {!files && (
          <label className="rb-row">
            <input type="checkbox" checked={changed} onChange={(e) => limit(e.target.checked)} />
            Only new or changed documents
          </label>
        )}
        {!!schema.length && (
          <label className="rb-row">
            <input type="checkbox" checked={enrich} onChange={(e) => context(e.target.checked)} />
            Include reviewed record values for enrichment
          </label>
        )}
        {choices.length ? (
          <div className="form-grid">
            <label className="project-field">
              Provider
              <select
                value={provider}
                onChange={(e) => {
                  choose(e.target.value);
                  override("");
                }}
              >
                {choices.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="project-field">
              Model
              <input
                value={model}
                placeholder={current?.model || "Provider default"}
                onChange={(e) => override(e.target.value)}
              />
            </label>
          </div>
        ) : (
          <button type="button" className="rb-btn" onClick={() => hub.wb.configure("providers")}>
            Set up a provider
          </button>
        )}
        <p className="muted">
          Review up to three sample documents before sharing excerpts with the provider. The full
          batch needs separate approval.
          {previous && " A completed preview will replace the previous one."}
        </p>
        {error}
        <div className="modal-actions">
          <button type="button" className="rb-btn" onClick={hub.close}>
            Cancel
          </button>
          <button
            className="rb-btn primary"
            type="submit"
            disabled={pending || !current || (!goal.trim() && !selected.length)}
          >
            <Sparkles size={14} />
            Prepare preview
          </button>
        </div>
      </form>
    </Modal>
  );
}
function ProposedView({ project, view }: { project: Project; view: View }) {
  const { data, error } = useProjectData<Rows>(
    "records",
    { project: project.id, view, limit: 3 },
    project.epoch,
  );
  const properties = columns(project.layout.fields);
  const label = (id?: string) => properties.find((f) => f.id === id)?.label ?? id;
  return (
    <div className="proposed-blocks">
      <h3>{view.name}</h3>
      {view.group && <p>Group by {label(view.group)}</p>}
      {view.sort && (
        <p>
          Sort by {label(view.sort)}, {view.desc ? "descending" : "ascending"}
        </p>
      )}
      {!!view.hidden?.length && <p>Hidden columns · {view.hidden.map(label).join(", ")}</p>}
      {view.filters?.map((f, i) => (
        <p key={i}>
          {label(f.field)} {filterOperators[f.op]}{" "}
          {["filled", "empty", "unverified"].includes(f.op) ? "" : display(f.value)}
        </p>
      ))}
      {error ? (
        <p className="form-error">{error}</p>
      ) : (
        data && (
          <div>
            <strong>
              {data.total} matching {data.total === 1 ? "record" : "records"}
            </strong>
            {data.items.map((row) => (
              <p key={row.id}>{row.name}</p>
            ))}
          </div>
        )
      )}
    </div>
  );
}

function ProposedBlocks({ blocks }: { blocks: Block[] }) {
  return (
    <div className="proposed-blocks">
      {blocks.map((b) => (
        <div key={b.id}>
          <small>{b.type}</small>
          {b.text ? (
            <Markdown text={b.text} />
          ) : (
            <code>
              {b.view || b.file} {b.group}
            </code>
          )}
        </div>
      ))}
    </div>
  );
}
function Samples({ hub, project, plan }: { hub: ProjectSpace; project: Project; plan: Plan }) {
  const [index, choose] = useState(0);
  const entry = plan.preview[index];
  const remaining = plan.files.length - plan.preview.length;
  return (
    <>
      <p className="muted">{plan.prompt}</p>
      <div className="sample-tabs">
        {plan.preview.map((sample, i) => (
          <button
            key={sample.file}
            className="rb-btn"
            type="button"
            onClick={() => choose(i)}
            aria-pressed={index === i}
          >
            <FileText size={14} />
            <span className="ellipsis">{sample.name}</span>
          </button>
        ))}
      </div>
      <div className="sample-grid">
        {plan.fields.map((field) => {
          const candidate = entry.values[field.id];
          const evidence = candidate.evidence;
          return (
            <div className="sample-line" key={field.id}>
              <div>
                <strong>{field.label}</strong>
                <small>{field.type}</small>
              </div>
              <div>
                {entry.before[field.id] != null && (
                  <div className="rb-row previous-value">
                    {display(entry.before[field.id])} <ArrowRight size={12} />
                  </div>
                )}
                <CandidateValue candidate={candidate} />
              </div>
              {evidence ? (
                <button
                  type="button"
                  className="sample-quote"
                  onClick={() => hub.showEvidence(project.id, evidence)}
                >
                  <span>
                    <BookOpen size={13} />
                    {evidence.location} {evidence.cell}
                    {evidence.method === "ocr" ? " · OCR" : ""}
                  </span>
                  <span className="excerpt">{evidence.quote}</span>
                </button>
              ) : (
                <span className="muted">No supporting passage</span>
              )}
            </div>
          );
        })}
      </div>
      {entry.partial && (
        <p className="rb-row">
          <CircleAlert size={14} />
          Only an excerpt of this document was sent for review.
        </p>
      )}
      <div className="run-scope">
        <strong>
          {plan.files.length} {plan.files.length === 1 ? "document" : "documents"} ·{" "}
          {plan.fields.length} {plan.fields.length === 1 ? "field" : "fields"} · {remaining} more
          provider {remaining === 1 ? "request" : "requests"}
        </strong>
        <p>
          {[plan.provider, plan.model].filter(Boolean).join(" · ")} · Sample results will be reused.
          Review all suggestions before using them in exports or SQL.
        </p>
        {!!plan.selectionSql && (
          <details>
            <summary>Selection query</summary>
            <pre className="source-passage">{plan.selectionSql}</pre>
          </details>
        )}
        <details>
          <summary>Included documents</summary>
          {plan.files.map((f) => (
            <p key={f.id}>{f.name}</p>
          ))}
        </details>
      </div>
    </>
  );
}
export function Suggestion({
  id,
  hub,
  project,
}: {
  id: string;
  hub: ProjectSpace;
  project: Project;
}) {
  const { data: plan, error } = useProjectData<Plan>("plan", { project: project.id, plan: id });
  const action = useAction();
  async function decide(allow: boolean) {
    await hub.flush();
    if (plan?.kind === "extract" && allow) {
      const job = await rpc<JobSummary>("start", {
        project: project.id,
        mode: "projectBatch",
        plan: id,
        confirmed: true,
      });
      hub.open({ type: "job", id: job.id });
    } else {
      await hub.status("decide", { plan: id, allow });
      hub.close();
      if (allow && plan?.kind === "page") await hub.navigate(project.id);
      if (allow && plan?.kind === "view" && !Array.isArray(plan.change))
        await hub.navigate(project.id, "register", plan.change.id);
    }
  }
  return (
    <Modal
      title={plan?.kind === "extract" ? "Extraction preview" : "Review suggestion"}
      close={hub.close}
      wide
    >
      {!plan ? (
        error ? (
          <p role="alert">{error}</p>
        ) : (
          <Loader />
        )
      ) : (
        <div className="project-form">
          <div className="rb-row">
            <h3>{plan.title}</h3>
            <div className="spacer" />
            <button
              className="link"
              type="button"
              onClick={() => hub.wb.copyLink({ kind: "review", project: project.id, id })}
            >
              Copy review link
            </button>
          </div>
          {plan.origin && <p className="muted">Requested via MCP · {plan.origin}</p>}
          {plan.kind === "extract" ? (
            <Samples hub={hub} project={project} plan={plan} />
          ) : (
            <>
              <p className="muted">
                These additions will appear in {project.name} after you accept.
              </p>
              {Array.isArray(plan.change) ? (
                <ProposedBlocks blocks={plan.change} />
              ) : (
                <ProposedView project={project} view={plan.change} />
              )}
            </>
          )}
          {action.error}
          <div className="modal-actions">
            <button
              type="button"
              className="rb-btn danger"
              disabled={action.pending}
              onClick={() => action.act(() => decide(false))}
            >
              Reject
            </button>
            {plan.kind === "extract" && (
              <button
                type="button"
                className="rb-btn"
                onClick={() =>
                  hub.open({
                    type: "extract",
                    previous: plan,
                    prompt: plan.prompt,
                    fields: plan.fields,
                    files: plan.files.map((f) => f.id),
                  })
                }
              >
                Revise preview
              </button>
            )}
            <button
              type="button"
              className="rb-btn primary"
              disabled={action.pending}
              onClick={() => action.act(() => decide(true))}
            >
              {plan.kind === "extract" ? (
                <>
                  <Play size={13} />
                  Run on {plan.files.length} {plan.files.length === 1 ? "document" : "documents"}
                </>
              ) : (
                <>
                  <Check size={14} />
                  Accept
                </>
              )}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
