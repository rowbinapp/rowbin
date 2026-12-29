import { ChevronLeft, Copy, FileStack, Pencil, Plus, Search, Trash2 } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { asError } from "./bridge";
import {
  actionNames,
  byContext,
  contexts,
  fieldNames,
  hasFields,
  matches,
  saveList,
  type Template,
  type TemplateContext,
  useTemplates,
} from "./templates";
import { IconButton } from "./ui";
import type { Workbench } from "./workbench";
import "./templates.css";

export function TemplatePreview({ item }: { item: Template }) {
  return (
    <div className="template-summary">
      <div>
        {contexts[item.context]} · {actionNames[item.action]}
      </div>
      {item.fields?.length ? <strong>Fields · {item.fields.join(", ")}</strong> : null}
      {item.instructions && <p>{item.instructions}</p>}
    </div>
  );
}

export function TemplateEditor({
  wb,
  initial,
  previous,
  index,
  close,
  compact = false,
}: {
  wb: Workbench;
  initial: Template;
  previous: Template[];
  index?: number;
  close: (saved?: boolean) => void;
  compact?: boolean;
}) {
  const [draft, set] = useState(initial);
  const [columns, edit] = useState(initial.fields?.join(", ") ?? "");
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const fields = hasFields(draft) ? fieldNames(columns) : [];
  const ready = !!draft.name.trim() && !!(draft.instructions.trim() || fields.length);
  function change(context: TemplateContext, action = draft.action) {
    const next = {
      ...draft,
      context,
      action: byContext[context].includes(action) ? action : byContext[context][0],
    };
    set(next);
  }
  async function save() {
    if (busy || !ready) return;
    wait(true);
    fail("");
    const items = previous.slice();
    items[index ?? previous.length] = {
      ...draft,
      name: draft.name.trim(),
      description: draft.description?.trim(),
      fields,
    };
    try {
      await saveList(wb, previous, items);
      close(true);
    } catch (e) {
      fail(asError(e));
    } finally {
      wait(false);
    }
  }
  return (
    <form
      className={`rb-form template-editor${compact ? " compact" : ""}`}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="rb-row">
        <IconButton
          label="Back to templates"
          icon={ChevronLeft}
          onClick={() => close()}
          disabled={busy}
        />
        <h3>
          {compact ? "Save as template" : index === undefined ? "New template" : "Edit template"}
        </h3>
      </div>
      <label>
        Template name
        <input
          ref={ref}
          value={draft.name}
          placeholder="Monthly invoice check"
          required
          onChange={(e) => set({ ...draft, name: e.target.value })}
        />
      </label>
      <label>
        Description
        <input
          value={draft.description ?? ""}
          placeholder="Optional"
          onChange={(e) => set({ ...draft, description: e.target.value })}
        />
      </label>
      {compact ? (
        <TemplatePreview item={draft} />
      ) : (
        <>
          <div className="template-scope">
            <label>
              Context
              <select
                aria-label="Context"
                value={draft.context}
                onChange={(e) => change(e.target.value as TemplateContext)}
              >
                {Object.entries(contexts).map(([key, label]) => (
                  <option value={key} key={key}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Action
              <select
                aria-label="Action"
                value={draft.action}
                onChange={(e) => change(draft.context, e.target.value as Template["action"])}
              >
                {byContext[draft.context].map((id) => (
                  <option key={id} value={id}>
                    {actionNames[id]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {hasFields(draft) && (
            <label>
              Field names
              <input
                placeholder="Supplier, Amount, Due date"
                value={columns}
                onChange={(e) => edit(e.target.value)}
              />
            </label>
          )}
          <label>
            Instructions
            <textarea
              aria-label="Instructions"
              rows={5}
              value={draft.instructions}
              placeholder="Describe what to check or produce…"
              onChange={(e) => set({ ...draft, instructions: e.target.value })}
            />
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => set({ ...draft, enabled: e.target.checked })}
            />
            Enabled
          </label>
        </>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <div className="rb-row">
        <span className="template-local">Saved on this computer</span>
        <div className="spacer" />
        <button type="button" className="rb-btn" disabled={busy} onClick={() => close()}>
          Cancel
        </button>
        <button type="submit" disabled={!ready || busy} className="rb-btn primary">
          {busy ? "Saving…" : "Save template"}
        </button>
      </div>
    </form>
  );
}
const blank: Template = {
  name: "",
  enabled: true,
  instructions: "",
  action: "ask",
  context: "table",
};
type Editing = { initial: Template; index?: number; previous: Template[] };
export function TemplateLibrary({ wb }: { wb: Workbench }) {
  const [state, edit] = useState<Editing>();
  const [term, search] = useState("");
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const { list, loading, error: loadError } = useTemplates(wb);
  const shown = list.filter((t) => matches(t, term));
  function open(initial: Template, index?: number) {
    fail("");
    edit({ initial, index, previous: list });
  }
  async function remove(item: Template) {
    const answer = await wb.decide(
      "Delete template?",
      `“${item.name}” will be removed from this computer. Past actions will stay in Activity.`,
      ["Cancel", "Delete template"],
    );
    if (answer !== "Delete template") return;
    wait(true);
    fail("");
    try {
      await saveList(
        wb,
        list,
        list.filter((t) => t !== item),
      );
    } catch (e) {
      fail(asError(e));
    } finally {
      wait(false);
    }
  }
  if (loading) return <p role="status">Loading templates…</p>;
  if (loadError)
    return (
      <p role="alert" className="form-error">
        {loadError}
      </p>
    );
  if (state)
    return (
      <TemplateEditor
        wb={wb}
        {...state}
        close={(saved) => {
          if (saved) search("");
          edit(undefined);
        }}
      />
    );
  return (
    <div className="template-library">
      <div className="rb-row">
        <h3>Templates</h3>
        <div className="spacer" />
        <button
          className="rb-btn primary"
          type="button"
          onClick={() => open(blank)}
          disabled={busy}
        >
          <Plus size={14} />
          New template
        </button>
      </div>
      <p>
        Reuse instructions with your current selection. Only the text and fields you review go into
        a copied MCP task.
      </p>
      {list.length > 0 && (
        <label className="composer-search">
          <Search size={15} />
          <input
            type="search"
            aria-label="Search templates"
            placeholder="Search templates"
            value={term}
            onChange={(e) => search(e.target.value)}
          />
        </label>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {shown.length === 0 && (
        <div className="template-empty">
          <FileStack size={23} />
          <strong>{list.length ? "No matching templates" : "No saved templates"}</strong>
          <p>
            {list.length
              ? "Try another search."
              : "Create one here or save instructions from any AI action."}
          </p>
        </div>
      )}
      {shown.map((t) => (
        <div key={t.name} className="template-entry">
          <div>
            <strong>{t.name}</strong>
            {t.description && <p>{t.description}</p>}
            <span>
              {contexts[t.context]} · {actionNames[t.action]}
            </span>
            {!t.enabled && <span className="template-disabled">Disabled</span>}
          </div>
          <div className="template-tools">
            <IconButton
              label={`Edit ${t.name}`}
              icon={Pencil}
              disabled={busy}
              onClick={() => open(t, list.indexOf(t))}
            />
            <IconButton
              label={`Duplicate ${t.name}`}
              icon={Copy}
              disabled={busy}
              onClick={() => open({ ...t, name: `${t.name} copy` })}
            />
            <IconButton
              label={`Delete ${t.name}`}
              icon={Trash2}
              disabled={busy}
              onClick={() => void remove(t)}
            />
          </div>
        </div>
      ))}
    </div>
  );
}
