import { Link2, Plus, Trash2, X } from "lucide-react";
import { useState } from "react";
import { IconButton, Modal, names } from "../ui";
import { useAction } from "./Configure";
import {
  columns,
  type Field,
  type FieldType,
  type Filter,
  fieldTypes,
  filterOperators,
  type Project,
  type ProjectSpace,
  type RecordRow,
  useProjectData,
  type View,
} from "./model";

const empty = { file: "", field: "document", sheet: "", key: "", display: "" };
type Lookup = typeof empty;

function Spreadsheet({
  project,
  value,
  change,
}: {
  project: Project;
  value: Lookup;
  change: (lookup: Lookup) => void;
}) {
  const [filter, search] = useState("");
  const tables = useProjectData<Pick<RecordRow, "id" | "name" | "path" | "kind" | "revision">[]>(
    "tables",
    { project: project.id, filter, file: value.file },
    project.epoch,
    filter ? 120 : 0,
  );
  const options = tables.data?.slice(0, 500) ?? [];
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const table of options) {
    if (names.has(table.name)) duplicates.add(table.name);
    names.add(table.name);
  }
  const file = options.find((f) => f.id === value.file);
  const { data, error } = useProjectData<{ sheet: string; columns: string[] }[]>(
    file ? "headers" : "",
    { project: project.id, file: file?.id, revision: file?.revision },
    project.epoch,
  );
  const header = data?.find((c) => c.sheet === value.sheet);
  return (
    <div className="project-form lookup-editor">
      <div className="rb-row">
        <Link2 size={15} />
        <strong>Match a row by key</strong>
      </div>
      <label className="project-field">
        Register key
        <select value={value.field} onChange={(e) => change({ ...value, field: e.target.value })}>
          <option value="document">Document name</option>
          {project.layout.fields
            .filter((f) => f.type !== "link")
            .map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
        </select>
      </label>
      {(filter || (tables.data?.length ?? 0) > 500) && (
        <label className="project-field">
          Find a reference table
          <input
            type="search"
            value={filter}
            onChange={(e) => search(e.target.value)}
            placeholder="Search file or folder names"
          />
        </label>
      )}
      {tables.error && (
        <p role="alert" className="form-error">
          {tables.error}
        </p>
      )}
      <label className="project-field">
        Reference table
        <select
          required
          value={value.file}
          onChange={(e) => change({ ...empty, file: e.target.value, field: value.field })}
        >
          <option value="">Choose a CSV or workbook</option>
          {options.map((f) => (
            <option key={f.id} value={f.id} title={f.path}>
              {duplicates.has(f.name) ? f.path : f.name}
            </option>
          ))}
        </select>
      </label>
      {file?.kind === "xlsx" && (
        <label className="project-field">
          Worksheet
          <select
            required
            value={value.sheet}
            onChange={(e) => change({ ...value, sheet: e.target.value, key: "", display: "" })}
          >
            <option value="">Choose a sheet</option>
            {data?.map((s) => (
              <option key={s.sheet}>{s.sheet}</option>
            ))}
          </select>
        </label>
      )}
      {!!file && data?.length === 0 && (
        <p className="muted">
          Include unique column headings in the first row to match this table.
        </p>
      )}
      {header && (
        <div className="form-grid">
          {(["key", "display"] as const).map((prop) => (
            <label key={prop} className="project-field">
              {prop === "key" ? "Match column" : "Return column"}
              <select
                required
                value={value[prop]}
                onChange={(e) => change({ ...value, [prop]: e.target.value })}
              >
                <option value="">Choose column</option>
                {header.columns
                  .filter((c) => !!c && header.columns.indexOf(c) === header.columns.lastIndexOf(c))
                  .map((c) => (
                    <option key={c}>{c}</option>
                  ))}
              </select>
            </label>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <p className="muted">
        Rowbin matches exact keys locally, ignoring case and outer spaces. Missing and duplicate
        keys need review.
      </p>
    </div>
  );
}
export function FieldDialog({
  hub,
  project,
  field,
}: {
  hub: ProjectSpace;
  project: Project;
  field?: Field;
}) {
  const [label, write] = useState(field?.label ?? "");
  const [type, choose] = useState<FieldType>(field?.type ?? "text");
  const [currencyField, unitFrom] = useState(field?.currencyField ?? "");
  const [currencyCode, code] = useState(field?.currencyCode ?? "");
  const [instruction, describe] = useState(field?.instruction ?? "");
  const [options, list] = useState(field?.options?.join(", ") ?? "");
  const [lookup, change] = useState(field?.lookup ?? empty);
  const { act, error, pending } = useAction();
  async function save() {
    const slug = label
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
    const reserved = [
      "document",
      "kind",
      "status",
      "constructor",
      "prototype",
      ...project.layout.fields.map((f) => f.id),
    ];
    const id =
      field?.id ??
      (slug && slug.length <= 90 && !reserved.includes(slug) ? slug : crypto.randomUUID());
    const next: Field = { id, type, label: label.trim() };
    if (type === "currency") {
      if (currencyField) next.currencyField = currencyField;
      else if (currencyCode) next.currencyCode = currencyCode;
    }
    if (type === "select")
      next.options = options
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    if (type === "link") next.lookup = lookup;
    else if (instruction.trim()) next.instruction = instruction.trim();
    const fields = project.layout.fields;
    await hub.layout({
      fields: field ? fields.map((f) => (f.id === field.id ? next : f)) : [...fields, next],
    });
    hub.close();
  }
  return (
    <Modal title={field ? "Edit field" : "New field"} close={hub.close}>
      <form
        className="project-form"
        onSubmit={(e) => {
          e.preventDefault();
          void act(save);
        }}
      >
        <div className="form-grid">
          <label className="project-field">
            Field name
            <input
              required
              value={label}
              placeholder="Supplier"
              onChange={(e) => write(e.target.value)}
            />
          </label>
          <label className="project-field">
            Field type
            <select
              value={type}
              disabled={!!field}
              onChange={(e) => choose(e.target.value as FieldType)}
            >
              {Object.entries(fieldTypes).map(([k, name]) => (
                <option key={k} value={k}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        </div>
        {type === "currency" && (
          <div className="form-grid">
            <label className="project-field">
              Currency source
              <select value={currencyField} onChange={(e) => unitFrom(e.target.value)}>
                <option value="">One currency</option>
                {project.layout.fields
                  .filter((f) => ["text", "select", "link"].includes(f.type))
                  .map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.label}
                    </option>
                  ))}
              </select>
            </label>
            {!currencyField && (
              <label className="project-field">
                Currency code
                <input
                  placeholder="USD"
                  value={currencyCode}
                  maxLength={3}
                  pattern="[A-Z]{3}"
                  onChange={(e) => code(e.target.value.toUpperCase())}
                />
              </label>
            )}
          </div>
        )}
        {type === "select" && (
          <label className="project-field">
            Options, separated by commas
            <input
              required
              value={options}
              disabled={!!field}
              onChange={(e) => list(e.target.value)}
            />
          </label>
        )}
        {type === "link" ? (
          <Spreadsheet project={project} value={lookup} change={change} />
        ) : (
          <label className="project-field">
            Extraction instructions
            <textarea
              rows={3}
              value={instruction}
              placeholder="What should the agent look for?"
              onChange={(e) => describe(e.target.value)}
            />
          </label>
        )}
        {error}
        <div className="modal-actions">
          <button type="button" className="rb-btn" onClick={hub.close}>
            Cancel
          </button>
          <button
            className="rb-btn primary"
            type="submit"
            disabled={
              pending || !label.trim() || (type === "link" && (!lookup.key || !lookup.display))
            }
          >
            {field ? "Save changes" : "Add field"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function ViewDialog({
  hub,
  project,
  view,
  edit,
}: {
  hub: ProjectSpace;
  project: Project;
  view: View;
  edit?: boolean;
}) {
  const [name, write] = useState(edit ? view.name : "");
  const [filters, set] = useState<Filter[]>(view.filters ?? []);
  const [hidden, hide] = useState(view.hidden ?? []);
  const [sort, order] = useState(view.sort ?? "");
  const [desc, reverse] = useState(view.desc ?? false);
  const [group, together] = useState(view.group ?? "");
  const options = columns(project.layout.fields);
  const choices = options.map((o) => (
    <option key={o.id} value={o.id}>
      {o.label}
    </option>
  ));
  const { act, pending, error } = useAction();
  const { views, blocks } = project.layout;
  async function save() {
    const next: View = {
      id: edit ? view.id : crypto.randomUUID(),
      name: name.trim(),
      hidden,
      filters,
      group,
      sort,
      desc,
    };
    await hub.layout({
      views: edit ? views.map((v) => (v.id === next.id ? next : v)) : [...views, next],
    });
    await hub.navigate(project.id, "register", next.id);
  }
  async function remove() {
    if (
      (await hub.wb.decide(
        "Remove this view?",
        "Embedded blocks using this view will show all records.",
        ["Cancel", "Remove"],
      )) !== "Remove"
    )
      return;
    await hub.layout({
      views: views.filter((v) => v.id !== view.id),
      blocks: blocks.map((b) => (b.view === view.id ? { ...b, view: "all" } : b)),
    });
    await hub.navigate(project.id, "register");
  }
  return (
    <Modal title={edit ? "Edit view" : "Save a view"} close={hub.close}>
      <form
        className="project-form view-editor"
        onSubmit={(e) => {
          e.preventDefault();
          void act(save);
        }}
      >
        <label className="project-field">
          View name
          <input
            required
            value={name}
            onChange={(e) => write(e.target.value)}
            placeholder="Open invoices"
          />
        </label>
        <div className="form-grid">
          <label className="project-field">
            Group by
            <select value={group} onChange={(e) => together(e.target.value)}>
              <option value="">No grouping</option>
              {choices}
            </select>
          </label>
          <label className="project-field">
            Sort by
            <select value={sort} onChange={(e) => order(e.target.value)}>
              <option value="">Default order</option>
              {choices}
            </select>
          </label>
        </div>
        {sort && (
          <label className="rb-row">
            <input type="checkbox" checked={desc} onChange={() => reverse(!desc)} />
            Descending order
          </label>
        )}
        <div className="project-field">
          <span>Filters</span>
          {filters.map((f, i) => {
            const meta = project.layout.fields.find((item) => item.id === f.field);
            const allowedOps =
              f.field === "status" || f.field === "kind"
                ? ["is", "not"]
                : f.field === "document"
                  ? ["contains", "is", "not"]
                  : meta?.type === "checkbox" || meta?.type === "select"
                    ? ["is", "not", "empty", "filled", "unverified"]
                    : meta?.type === "number" || meta?.type === "currency" || meta?.type === "date"
                      ? ["is", "not", "gt", "lt", "gte", "lte", "empty", "filled", "unverified"]
                      : ["contains", "is", "not", "empty", "filled", "unverified"];
            const statusOptions: [string, string][] = [
              ["ready", "Reviewed"],
              ["review", "For review"],
              ["new", "New"],
              ["stale", "Changed"],
              ["conflict", "Conflict"],
              ["error", "Error"],
              ["missing", "Missing"],
            ];
            const kindOptions = Object.entries(names);
            const checkboxOptions: [string, string][] = [
              ["true", "Yes"],
              ["false", "No"],
            ];
            const selectOptions =
              f.field === "status"
                ? statusOptions
                : f.field === "kind"
                  ? kindOptions
                  : meta?.type === "checkbox"
                    ? checkboxOptions
                    : meta?.type === "select"
                      ? (meta.options ?? []).map((opt): [string, string] => [opt, opt])
                      : null;
            const defaultValue = (fieldId: string) => {
              if (fieldId === "status") return "ready";
              if (fieldId === "kind") return "pdf";
              const target = project.layout.fields.find((item) => item.id === fieldId);
              if (target?.type === "checkbox") return "true";
              if (target?.type === "select") return target.options?.[0] ?? "";
              return "";
            };
            const opsForField = (fieldId: string) => {
              if (fieldId === "status" || fieldId === "kind") return ["is", "not"];
              if (fieldId === "document") return ["contains", "is", "not"];
              const target = project.layout.fields.find((item) => item.id === fieldId);
              if (target?.type === "checkbox" || target?.type === "select")
                return ["is", "not", "empty", "filled", "unverified"];
              if (
                target?.type === "number" ||
                target?.type === "currency" ||
                target?.type === "date"
              )
                return ["is", "not", "gt", "lt", "gte", "lte", "empty", "filled", "unverified"];
              return ["contains", "is", "not", "empty", "filled", "unverified"];
            };
            const currentVal = String(f.value ?? "");
            function change(next: Partial<Filter>) {
              set(filters.map((p, j) => (i === j ? { ...p, ...next } : p)));
            }
            return (
              <div className="rb-row filter-condition" key={i}>
                <select
                  aria-label={`Filter field ${i + 1}`}
                  value={f.field}
                  onChange={(e) => {
                    const nextField = e.target.value;
                    const nextOps = opsForField(nextField);
                    change({
                      field: nextField,
                      op: nextOps.includes(f.op) ? f.op : nextOps[0],
                      value: defaultValue(nextField),
                    });
                  }}
                >
                  {choices}
                </select>
                <select
                  aria-label={`Filter operator ${i + 1}`}
                  value={allowedOps.includes(f.op) ? f.op : allowedOps[0]}
                  onChange={(e) => change({ op: e.target.value })}
                >
                  {allowedOps.map((id) => (
                    <option key={id} value={id}>
                      {filterOperators[id]}
                    </option>
                  ))}
                </select>
                {!["filled", "empty", "unverified"].includes(f.op) &&
                  (selectOptions ? (
                    <select
                      required
                      aria-label={`Filter value ${i + 1}`}
                      value={currentVal}
                      onChange={(e) => change({ value: e.target.value })}
                    >
                      {!currentVal && (
                        <option value="" disabled>
                          Choose value
                        </option>
                      )}
                      {currentVal && !selectOptions.some(([v]) => v === currentVal) && (
                        <option value={currentVal}>{currentVal}</option>
                      )}
                      {selectOptions.map(([val, label]) => (
                        <option key={val} value={val}>
                          {label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      required
                      type={meta?.type === "date" ? "date" : "text"}
                      inputMode={
                        meta?.type === "number" || meta?.type === "currency" ? "decimal" : undefined
                      }
                      aria-label={`Filter value ${i + 1}`}
                      value={currentVal}
                      onChange={(e) => change({ value: e.target.value })}
                    />
                  ))}
                <IconButton
                  icon={X}
                  label="Remove filter"
                  onClick={() => set(filters.filter((_, j) => j !== i))}
                />
              </div>
            );
          })}
          <button
            className="link rb-row"
            type="button"
            onClick={() => set([...filters, { field: "status", op: "is", value: "ready" }])}
          >
            <Plus size={13} />
            Add filter
          </button>
        </div>
        <fieldset className="field-choices">
          <legend>Visible columns</legend>
          {options.slice(1).map((f) => (
            <label className="rb-row" key={f.id}>
              <input
                type="checkbox"
                checked={!hidden.includes(f.id)}
                onChange={(e) =>
                  hide(e.target.checked ? hidden.filter((id) => id !== f.id) : [...hidden, f.id])
                }
              />
              {f.label}
            </label>
          ))}
        </fieldset>
        {error}
        <div className="modal-actions">
          {edit && (
            <button type="button" className="rb-btn danger" onClick={() => act(remove)}>
              <Trash2 size={13} />
              Remove
            </button>
          )}
          <button type="button" className="rb-btn" onClick={hub.close}>
            Cancel
          </button>
          <button className="rb-btn primary" type="submit" disabled={pending || !name.trim()}>
            Save view
          </button>
        </div>
      </form>
    </Modal>
  );
}
