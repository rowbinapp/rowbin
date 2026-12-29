import { ArrowLeft, ChevronDown, FileStack, Plus, Search, Settings2 } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { Intent } from "./actionScope";
import { ComposerMenu } from "./ComposerMenu";
import { TemplateEditor, TemplatePreview } from "./TemplateLibrary";
import {
  actionNames,
  fieldNames,
  matches,
  type Template,
  type TemplateContext,
  useTemplates,
} from "./templates";
import { IconButton } from "./ui";
import type { Workbench } from "./workbench";

type Props = {
  wb: Workbench;
  action: Intent;
  context: TemplateContext;
  instructions: string;
  fields?: string;
  apply: (t: Template) => void;
  disabled?: boolean;
};

export function TemplatePicker(props: Props) {
  const [anchor, open] = useState<HTMLButtonElement | null>(null);
  const { wb, action, context, fields, instructions, disabled } = props;
  function close(restore = true) {
    open(null);
    if (restore) anchor?.focus({ preventScroll: true });
  }
  if (action === "ocr" || action === "sql") return null;
  return (
    <>
      <button
        type="button"
        className="template-trigger"
        disabled={disabled}
        aria-expanded={!!anchor}
        onClick={(e) => open(anchor ? null : e.currentTarget)}
      >
        <FileStack size={14} />
        Templates
        <ChevronDown size={12} />
      </button>
      {anchor && (
        <ComposerMenu label="Action templates" anchor={anchor} align="end" close={close}>
          <Browse
            wb={wb}
            current={{
              name: "",
              context,
              action,
              fields: fieldNames(fields ?? ""),
              instructions,
              enabled: true,
            }}
            apply={props.apply}
            close={close}
          />
        </ComposerMenu>
      )}
    </>
  );
}

function Browse({
  wb,
  current,
  apply,
  close,
}: {
  wb: Workbench;
  current: Template;
  apply: Props["apply"];
  close: (restore?: boolean) => void;
}) {
  const [term, search] = useState("");
  const [preview, select] = useState<Template>();
  const [previous, save] = useState<Template[]>();
  const initial = useRef<HTMLInputElement>(null);
  const accept = useRef<HTMLButtonElement>(null);
  const { list, loading, error } = useTemplates(wb);
  const choices = list.filter(
    (t) =>
      t.enabled &&
      (t.context === "any" || (current.context === t.context && current.action === t.action)) &&
      matches(t, term),
  );
  const ready = !!current.instructions.trim() || !!current.fields?.length;
  useLayoutEffect(() => {
    if (!previous) (preview ? accept.current : initial.current)?.focus({ preventScroll: true });
  }, [preview, previous]);
  if (previous)
    return (
      <TemplateEditor
        compact
        wb={wb}
        previous={previous}
        initial={current}
        close={(saved) => {
          if (saved) {
            close();
            wb.say("Template saved");
          } else save(undefined);
        }}
      />
    );
  if (preview)
    return (
      <div className="template-apply">
        <div className="rb-row">
          <IconButton
            icon={ArrowLeft}
            label="Back to templates"
            onClick={() => select(undefined)}
          />
          <strong className="ellipsis">{preview.name}</strong>
        </div>
        {preview.description && <p>{preview.description}</p>}
        <TemplatePreview item={preview} />
        <p>
          {ready
            ? "Replaces the instructions" +
              (preview.action !== "any" && current.fields?.length ? " and field names" : "") +
              " in this task."
            : "Uses the current selection."}
        </p>
        <div className="rb-row">
          <button type="button" className="rb-btn" onClick={() => close()}>
            Cancel
          </button>
          <div className="spacer" />
          <button
            ref={accept}
            className="rb-btn primary"
            type="button"
            onClick={() => {
              close(false);
              apply(preview);
            }}
          >
            Apply template
          </button>
        </div>
      </div>
    );
  return (
    <>
      <label className="composer-search">
        <Search size={15} />
        <input
          ref={initial}
          data-initial=""
          aria-label="Search templates"
          placeholder="Search templates"
          type="search"
          value={term}
          onChange={(e) => search(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && choices[0] && !e.nativeEvent.isComposing) {
              e.preventDefault();
              select(choices[0]);
            }
          }}
        />
      </label>
      <div className="template-scroll">
        {loading && (
          <p className="menu-note" role="status">
            Loading templates…
          </p>
        )}
        {error && (
          <p className="menu-error" role="alert">
            {error}
          </p>
        )}
        {!loading && !error && choices.length === 0 && (
          <p className="menu-note">
            {term
              ? "No matching templates"
              : "No saved templates for " +
                actionNames[current.action] +
                ". " +
                (ready
                  ? "Save these instructions to reuse them."
                  : "Write instructions to save your first template.")}
          </p>
        )}
        {choices.map((t) => (
          <button className="template-choice" key={t.name} type="button" onClick={() => select(t)}>
            <strong className="ellipsis">{t.name}</strong>
            <span className="ellipsis">
              {t.description || t.instructions || t.fields?.join(", ")}
            </span>
          </button>
        ))}
      </div>
      <div className="menu-actions">
        <button type="button" disabled={!ready || loading || !!error} onClick={() => save(list)}>
          <Plus size={14} />
          Save as template
        </button>
        <button
          type="button"
          onClick={() => {
            close(false);
            wb.configure("templates");
          }}
        >
          <Settings2 size={14} />
          Manage templates
        </button>
      </div>
    </>
  );
}
