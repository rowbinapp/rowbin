import "./changes.css";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CircleCheck,
  FolderPlus,
  Link2,
  Pencil,
  Undo2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { asError, basename } from "../bridge";
import { parentFolder, windows } from "../platform";
import { IconButton, Loader, Modal } from "../ui";
import type { Workbench } from "../workbench";
import {
  type Change,
  type ChangeSet,
  changes,
  type Operation,
  origin,
  plural,
  progress,
} from "./changes";

function inputs(rows: Change[]): Operation[] {
  return rows.map(({ type, path, revision, to, selected }) => ({
    type,
    path,
    revision,
    to,
    selected,
  }));
}

function displayName(path: string) {
  return windows ? (path.split(/[\\/]/).at(-1) ?? path) : basename(path);
}

function location(path: string) {
  return path.slice(0, path.length - displayName(path).length).replace(/[\\/]$/, "");
}

function Locator({ path, base }: { path: string; base?: string }) {
  const dir = location(path);
  return (
    <span className="change-locator" title={path}>
      <bdi>{displayName(path)}</bdi>
      {dir && dir !== base && <small dir="ltr">{dir}</small>}
    </span>
  );
}

function operationLabel(row: Change) {
  if (row.type === "mkdir") return "New folder";
  return location(row.path) === location(row.to ?? "") ? "Rename" : "Move";
}
function breakdown(rows: Change[]) {
  const folders = rows.filter((r) => r.type === "mkdir").length;
  const renames = rows.filter((r) => operationLabel(r) === "Rename").length;
  const moves = rows.length - folders - renames;
  return [
    renames && plural(renames, "rename"),
    moves && plural(moves, "move"),
    folders && plural(folders, "folder"),
  ]
    .filter(Boolean)
    .join(" · ");
}
function commonFolder(set: ChangeSet) {
  if (set.root) return;
  const rows = set.operations.filter((r) => r.type === "move");
  if (!rows.length) return;
  const base = parentFolder(rows[0].path);
  return rows.every((r) => parentFolder(r.path) === base) ? base : undefined;
}

function Row({
  row,
  base,
  pending,
  editable,
  editing,
  update,
  edit,
}: {
  row: Change;
  base?: string;
  pending: boolean;
  editable: boolean;
  editing: boolean;
  update: (value: Partial<Change>) => void;
  edit: () => void;
}) {
  const name = displayName(row.path);
  const move = row.type === "move";
  const dest = row.to ?? row.path;
  const note = row.undone
    ? "Undone"
    : row.completed
      ? "Applied"
      : !row.selected
        ? "Skipped"
        : "Not applied";
  return (
    <div className="change-line" data-selected={row.selected} data-conflict={!!row.conflict}>
      {pending ? (
        <input
          type="checkbox"
          aria-label={`Include ${name}`}
          checked={row.selected}
          onChange={(e) => update({ selected: e.target.checked })}
        />
      ) : row.completed ? (
        <Check className="step-done" size={16} aria-label={note} />
      ) : (
        <span />
      )}
      <span className="change-kind">{pending ? operationLabel(row) : note}</span>
      {move ? (
        <Locator path={row.path} base={base} />
      ) : (
        <span className="create-mark">
          <FolderPlus size={17} /> Folder
        </span>
      )}
      <ArrowRight size={14} className="change-arrow" />
      {editing ? (
        <input
          className="change-edit"
          type="text"
          aria-label={`Destination for ${name}`}
          ref={(node) => {
            if (node && node.dataset.initialized !== "true") {
              node.dataset.initialized = "true";
              node.focus();
              const filename = displayName(node.value);
              const start = node.value.length - filename.length;
              const dot = move ? filename.lastIndexOf(".") : -1;
              node.setSelectionRange(start, dot > 0 ? start + dot : node.value.length);
            }
          }}
          value={dest}
          onChange={(e) => update(move ? { to: e.target.value } : { path: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              edit();
            }
          }}
        />
      ) : (
        <Locator path={dest} base={base} />
      )}
      {editable ? (
        <IconButton
          icon={editing ? Check : Pencil}
          label={editing ? "Finish editing" : `Edit destination for ${name}`}
          onClick={edit}
        />
      ) : (
        <span />
      )}
      {row.conflict && (
        <div className="row-conflict">
          <AlertTriangle size={13} />
          {row.conflict}
        </div>
      )}
      {row.warnings.map((warning) => (
        <div key={warning} className="row-warning">
          <AlertTriangle size={13} />
          {warning}
        </div>
      ))}
    </div>
  );
}

function titleOf(set?: ChangeSet) {
  if (!set) return "Review changes";
  if (set.status === "pending") return set.undoOf ? "Review undo" : "Review changes";
  if (set.status === "applying") return "Applying changes";
  if (set.status === "interrupted") return "Changes interrupted";
  if (set.status === "completed") return set.undoOf ? "Files restored" : "Changes applied";
  if (set.status === "undone") return "Changes undone";
  return set.status === "rejected" ? "Proposal rejected" : "Access changed";
}

export function ChangeReview({ wb, id }: { wb: Workbench; id: string }) {
  const [saved, setSaved] = useState<ChangeSet>();
  const [rows, setRows] = useState<Change[]>();
  const [checked, check] = useState<Change[]>();
  const [editing, edit] = useState<number>();
  const [onlyConflicts, filter] = useState(false);
  const [completed, updateProgress] = useState(0);
  const [busy, wait] = useState("");
  const [error, fail] = useState("");
  const [invalid, block] = useState("");
  const [request, reload] = useState({ id });
  const tools = wb.fileTools;
  const close = async () => {
    if (busy) return;
    if (
      rows &&
      (await wb.decide(
        "Discard your review edits?",
        "The saved proposal will remain in the review inbox.",
        ["Keep editing", "Discard edits"],
      )) !== "Discard edits"
    )
      return;
    tools.close();
  };
  const undo = !!saved?.undoOf;
  const pending = saved?.status === "pending";
  const dirty = rows !== undefined;
  const needsSave = dirty || saved?.needsReview;
  const checking = dirty && !checked && !invalid;
  const current = checked ?? rows ?? saved?.operations ?? [];
  const selected = current.filter((row) => row.selected);
  const conflict = selected.some((row) => row.conflict);
  const hasConflicts = current.some((row) => row.conflict);
  const filtered = onlyConflicts && hasConflicts && pending;
  const base = saved && commonFolder(saved);
  const applyLabel = undo
    ? `Undo ${plural(selected.length, "move")}`
    : `Apply ${plural(selected.length, "change")}`;
  const applying = saved?.status === "applying";

  useEffect(() => {
    if (busy !== "apply") return;
    let active = true;
    let timer = setTimeout(read, 500);
    async function read() {
      try {
        const summary = await progress(id);
        if (active) updateProgress(summary.counts.completed);
      } catch {
        // The publish request returns the authoritative result.
      } finally {
        if (active) timer = setTimeout(read, 700);
      }
    }
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [busy, id]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const result = await changes("show", request);
        if (!active) return;
        setSaved(result);
        if (result.status === "applying") timer = setTimeout(read, 700);
      } catch (e) {
        if (active) fail(asError(e));
      }
    }
    void read();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [request]);

  useEffect(() => {
    if (!rows || !saved) return;
    let active = true;
    const timer = setTimeout(() => {
      void changes("preview", {
        id,
        version: saved.version,
        plan: { operations: inputs(rows) },
      }).then(
        (result) => {
          if (active) check(result.operations);
        },
        (e) => {
          if (active) block(asError(e));
        },
      );
    }, 180);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [rows, saved, id]);

  function change(next: Change[]) {
    setRows(next);
    check(undefined);
    fail("");
    block("");
  }
  function refresh() {
    filter(false);
    setSaved(undefined);
    setRows(undefined);
    check(undefined);
    fail("");
    block("");
    edit(undefined);
    reload({ id });
  }
  async function act(action: "apply" | "reject" | "undo" | "revise" | "remaining") {
    if (!saved || busy) return;
    wait(action);
    updateProgress(0);
    fail("");
    try {
      if (action === "apply") {
        for (const row of selected) {
          if (row.type !== "move") continue;
          const path = saved.root ? joinShared(saved.root, row.path) : row.path;
          const tab = wb.tabs.find((doc) => doc.path === path);
          if (tab && (tab.version !== tab.written || tab.meta.revision !== row.revision))
            throw Error(
              "An open file has changed. Check its current contents before starting a new batch.",
            );
        }
      }
      const result = await changes(action, {
        id,
        version: saved.version,
        ...(action === "apply" ? { confirm: true } : {}),
        ...(action === "revise" ? { plan: { operations: inputs(current) } } : {}),
      });
      if (action === "apply") {
        tools.selectionEpoch++;
        tools.offer = undefined;
      }
      if (result.id !== id) tools.show({ type: "changeset", id: result.id });
      else {
        setSaved(result);
        setRows(undefined);
        check(undefined);
        edit(undefined);
        filter(false);
        block("");
      }
      void tools.refresh().catch(wb.report);
    } catch (e) {
      fail(asError(e));
    } finally {
      wait("");
    }
  }

  return (
    <Modal title={titleOf(saved)} wide close={close}>
      {!saved && !error && <Loader message="Checking files…" />}
      {saved && (
        <div className="change-review">
          <div className="change-title">
            <h3>{saved.title}</h3>
            <span>
              {origin(saved.source)} · Version {saved.version}
            </span>
            <IconButton
              label="Copy change set link"
              icon={Link2}
              onClick={() => wb.copyLink({ kind: "changeset", id })}
            />
          </div>
          {(saved.root || base) && (
            <p className="change-root" dir="ltr">
              {saved.root || base}
            </p>
          )}
          {undo && (
            <p className="undo-explanation">
              Only unchanged files can return to their original locations. Created folders will stay
              in place.
            </p>
          )}
          {saved.error && (
            <p className="form-error" role="alert">
              {saved.error}
            </p>
          )}
          {pending && saved.needsReview && (
            <p className="row-warning" role="status">
              <AlertTriangle size={14} /> Review updated. A conflict cleared or access changed.
              Check the selection and save this review.
            </p>
          )}
          <div className="change-counts">
            {pending ? (
              <>
                <strong>
                  {selected.length} of {current.length} selected
                </strong>
                <span className="change-breakdown">{breakdown(selected)}</span>
                {hasConflicts && (
                  <button
                    type="button"
                    className="change-count-alert"
                    disabled={!!busy}
                    onClick={() => {
                      filter(!filtered);
                      edit(undefined);
                    }}
                    aria-label={filtered ? "Show all changes" : "Show only conflicts"}
                    aria-pressed={filtered}
                  >
                    <AlertTriangle size={13} />
                    {filtered
                      ? "Show all changes"
                      : plural(current.filter((row) => row.conflict).length, "conflict")}
                  </button>
                )}
                <span className="spacer" />
                <button
                  type="button"
                  className="link"
                  disabled={!!busy || checking || !!invalid}
                  onClick={() => {
                    const clear = current.every((r) => r.selected || r.conflict) && !hasConflicts;
                    change(current.map((row) => ({ ...row, selected: !clear && !row.conflict })));
                  }}
                >
                  {hasConflicts
                    ? "Select all valid"
                    : selected.length === current.length
                      ? "Clear selection"
                      : "Select all"}
                </button>
              </>
            ) : (
              <>
                {(saved.status === "completed" || saved.status === "undone") && (
                  <CircleCheck size={15} />
                )}
                <strong>
                  {plural(saved.counts.completed, undo ? "move" : "change")}{" "}
                  {undo ? "undone" : "applied"}
                </strong>
                {!!saved.counts.skipped && <span>{saved.counts.skipped} skipped</span>}
                {!!saved.counts.undone && <span>{saved.counts.undone} undone</span>}
              </>
            )}
          </div>
          {/* Completed rows have no focusable controls for keyboard scrolling. */}
          <fieldset
            disabled={!!busy}
            className="change-table"
            aria-label="File changes"
            tabIndex={pending ? undefined : 0}
          >
            <div className="change-line pair-head">
              <span />
              <span>{pending ? "Action" : "Status"}</span>
              <span>{pending ? "Current name" : "Original name"}</span>
              <span />
              <span>Destination</span>
            </div>
            {current.map((row, i) =>
              filtered && !row.conflict && editing !== i ? null : (
                <Row
                  key={i}
                  row={row}
                  base={base}
                  pending={pending}
                  editable={pending && !undo}
                  editing={editing === i}
                  edit={() => edit(editing === i ? undefined : i)}
                  update={(value) =>
                    change(current.map((r, j) => (i === j ? { ...row, ...value } : r)))
                  }
                />
              ),
            )}
          </fieldset>
          {editing !== undefined && (
            <p className="change-edit-hint">
              {saved.root
                ? "Use a path relative to the shared folder."
                : "Use the full destination path."}{" "}
              {current[editing]?.type === "move" && "Keep the original file extension."}
            </p>
          )}
          {invalid && (
            <p className="form-error" role="alert">
              {invalid}
            </p>
          )}
          {pending && (
            <div className="change-foot">
              <button
                type="button"
                className="rb-btn danger"
                disabled={!!busy}
                onClick={() => void act("reject")}
              >
                Reject
              </button>
              <span className="spacer" />
              <span role="status" className="muted">
                {busy === "apply"
                  ? `Applying ${completed} of ${selected.length}…`
                  : checking
                    ? "Checking…"
                    : dirty
                      ? "Save to review this version"
                      : conflict
                        ? "Fix or skip conflicts"
                        : ""}
              </span>
              {dirty ? (
                <button
                  type="button"
                  className="rb-btn"
                  disabled={!!busy}
                  onClick={() => {
                    refresh();
                  }}
                >
                  Discard edits
                </button>
              ) : (
                <button type="button" className="rb-btn" disabled={!!busy} onClick={close}>
                  Review later
                </button>
              )}
              {needsSave ? (
                <button
                  type="button"
                  className="rb-btn primary"
                  disabled={!!busy || checking || !!invalid}
                  onClick={() => void act("revise")}
                >
                  Save review
                </button>
              ) : (
                <button
                  type="button"
                  className="rb-btn primary"
                  disabled={!!busy || conflict || !selected.length}
                  onClick={() => void act("apply")}
                >
                  {applyLabel}
                </button>
              )}
            </div>
          )}
          {!pending && (
            <div className="change-foot">
              {!applying && !undo && saved.counts.reversible > 0 && (
                <button
                  className="rb-btn"
                  disabled={!!busy}
                  type="button"
                  onClick={() => void act("undo")}
                >
                  <Undo2 size={15} />
                  Undo
                </button>
              )}
              <span className="spacer" />
              {saved.status === "interrupted" && saved.counts.selected > saved.counts.completed && (
                <button
                  className="rb-btn"
                  type="button"
                  disabled={!!busy}
                  onClick={() => void act("remaining")}
                >
                  Review remaining
                </button>
              )}
              <button type="button" className="rb-btn primary" disabled={!!busy} onClick={close}>
                Done
              </button>
            </div>
          )}
        </div>
      )}
      {error && (
        <div className="change-error">
          <p className="form-error" role="alert">
            {error}
          </p>
          <button className="rb-btn" type="button" onClick={refresh}>
            Reload review
          </button>
        </div>
      )}
    </Modal>
  );
}
function joinShared(root: string, name: string) {
  return root + (windows ? "\\" : "/") + name;
}
