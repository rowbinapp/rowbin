import {
  Copy,
  Ellipsis,
  File,
  FilePenLine,
  Folder,
  FolderInput,
  FolderOpen,
  History,
  Trash2,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { asError, basename, chooseFolder, type FileItem, kindOf, readable, rpc } from "../bridge";
import { childPath, parentFolder } from "../platform";
import { FileIcon, IconButton, Modal } from "../ui";
import type { Workbench } from "../workbench";
import { AgentDialog, ResourceAction } from "./AgentHandoff";
import { BatchForm } from "./BatchForm";
import { ChangeReview } from "./ChangeReview";
import { maxFiles, plural } from "./changes";
import { type FileStatus, type Resource, selection } from "./model";
import { AddFiles } from "./ProjectFiles";

export function ItemIcon({ item }: { item: FileItem }) {
  if (item.folder) return <Folder className="folder-symbol" size={17} />;
  return item.supported === false ? (
    <File className="muted" size={16} />
  ) : (
    <FileIcon kind={kindOf(item.path)} />
  );
}
export function FileRow({
  item,
  wb,
  openFolder,
  detail,
  control,
  selected,
}: {
  item: FileItem;
  wb: Workbench;
  openFolder?: (path: string) => void;
  detail?: ReactNode;
  control?: ReactNode;
  selected?: boolean;
}) {
  const { path } = item;
  const name = basename(path);
  return (
    <div className="file-entry" data-selected={selected || undefined}>
      {control}
      <button
        className="file-open"
        type="button"
        title={path}
        aria-label={name}
        onClick={() => {
          if (item.folder) {
            if (openFolder) openFolder(path);
            else void wb.run(() => wb.folder(path));
          } else if (item.supported === false) wb.fileTools.manage(item);
          else void wb.open([path]);
        }}
      >
        <ItemIcon item={item} />
        <span className="ellipsis">{name}</span>
        {item.dirty ? (
          <span className="tag">Draft</span>
        ) : item.localVersion ? (
          <span className="tag">Local version</span>
        ) : null}
        <small className="ellipsis">
          <bdi>
            {detail ??
              (item.folder
                ? "Folder"
                : item.supported === false
                  ? "File"
                  : item.kind?.toUpperCase())}
          </bdi>
        </small>
      </button>
      {!item.folder && (
        <IconButton
          label={`Manage ${name}`}
          icon={Ellipsis}
          onClick={() => wb.fileTools.manage(item)}
        />
      )}
    </div>
  );
}

type Action = "rename" | "move" | "duplicate" | "trash" | "mkdir";
const labels: Record<Action, [string, string]> = {
  rename: ["Rename", "Apply rename"],
  move: ["Move", "Move file"],
  duplicate: ["Duplicate", "Save copy"],
  trash: ["Move to Trash", "Confirm Trash"],
  mkdir: ["New folder", "Create folder"],
};
const actions = [
  ["rename", FilePenLine],
  ["move", FolderInput],
  ["duplicate", Copy],
  ["trash", Trash2],
] as const;
function copyName(file: string) {
  const split = file.lastIndexOf(".");
  return split > 0 ? `${file.slice(0, split)} copy${file.slice(split)}` : `${file} copy`;
}

function Manage({ wb, path, folder }: { wb: Workbench; path: string; folder?: boolean }) {
  const tools = wb.fileTools;
  const original = basename(path);
  const [action, pick] = useState<Action | undefined>(folder ? "mkdir" : undefined);
  const [name, rename] = useState(folder ? "" : original);
  const [dir, move] = useState(folder ? path : parentFolder(path));
  const [state, set] = useState<FileStatus>();
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  useEffect(() => {
    if (folder) return;
    let live = true;
    void tools.status(path).then(
      (result) => {
        if (live) set(result);
      },
      (e) => {
        if (live) fail(asError(e));
      },
    );
    return () => {
      live = false;
    };
  }, [tools, folder, path]);
  async function run(fn: () => Promise<void>) {
    fail("");
    wait(true);
    try {
      await fn();
    } catch (e) {
      fail(asError(e));
    } finally {
      wait(false);
    }
  }
  const close = () => {
    if (!busy) tools.close();
  };
  const submit = () =>
    run(async () => {
      if (!action || (!state && !folder)) return;
      const tab = wb.tabs.find((t) => t.path === path);
      if (tab && (tab.version !== tab.written || tab.meta.revision !== state?.revision))
        throw Error("The open file changed. Close this dialog and check the file again.");
      const target = action === "trash" ? undefined : childPath(dir, name);
      const op = action === "rename" ? "move" : action;
      const result = await rpc<{ path: string; revision: string }>(
        op,
        op === "mkdir"
          ? { path: target }
          : { path, to: target, revision: state?.revision, fileId: state?.fileId },
      );
      tools.close();
      if (op === "move") await wb.followMove(path, result.path, result.revision);
      else {
        if (op === "trash" && tab) await wb.close(tab);
        await tools.refresh();
        if (op === "duplicate") tools.suggest(selection([result.path], wb.projects.active?.id));
      }
      wb.say(
        action === "trash"
          ? "Moved to Trash"
          : action === "mkdir"
            ? "Folder created"
            : action === "duplicate"
              ? "Copy saved"
              : action === "move"
                ? "File moved"
                : "File renamed",
      );
    });
  return (
    <Modal title={action ? labels[action][0] : original} close={close}>
      <div className="file-manager">
        <p className="file-location" dir="ltr">
          {path}
        </p>
        {!action && (
          <>
            {state && (
              <p className="muted">
                {state.size.toLocaleString()} bytes
                {!state.supported
                  ? " · Available for file management only"
                  : state.dirty
                    ? " · Unsaved draft"
                    : state.localVersion
                      ? " · Local version"
                      : ""}
              </p>
            )}
            {state?.conflict && (
              <p role="alert">
                Resolve the external change in the editor before organizing this file.
              </p>
            )}
            <div className="file-actions">
              {actions.map(([key, Icon]) => (
                <button
                  type="button"
                  key={key}
                  disabled={
                    !state ||
                    state.conflict ||
                    (key === "trash" && !!(state.dirty || state.localVersion))
                  }
                  onClick={() => {
                    pick(key);
                    rename(key === "duplicate" ? copyName(original) : original);
                  }}
                >
                  <Icon size={16} />
                  {labels[key][0]}
                </button>
              ))}
              {state?.supported &&
                !state.readOnly &&
                !["pdf", "parquet"].includes(kindOf(path)) && (
                  <button
                    type="button"
                    onClick={async () => {
                      tools.close();
                      await wb.open([path]);
                      const tab = wb.tabs.find((t) => t.path === path);
                      if (tab) wb.showHistory(tab);
                    }}
                  >
                    <History size={16} />
                    Version history
                  </button>
                )}
            </div>
            {state && (state.dirty || state.localVersion) && (
              <p className="muted">
                Publish or discard the working copy before moving the file to Trash.
              </p>
            )}
            {state && <ResourceAction wb={wb} resource={selection([path])} />}
          </>
        )}
        {action && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            {action === "trash" ? (
              <p>
                Send <strong>{original}</strong> to the system Trash? This removes the file from its
                folder and any local links to it.
              </p>
            ) : (
              <>
                <label className="file-field">
                  {folder ? "Folder name" : "File name"}
                  <input
                    required
                    value={name}
                    onChange={(e) => rename(e.target.value)}
                    onFocus={(e) => e.target.select()}
                  />
                </label>
                {(action === "move" || action === "duplicate") && (
                  <div className="file-destination">
                    <span className="ellipsis" dir="ltr" title={dir}>
                      {dir}
                    </span>
                    <button
                      type="button"
                      className="rb-btn"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          const next = await chooseFolder();
                          if (next) move(next);
                        })
                      }
                    >
                      <FolderOpen size={15} />
                      Choose folder
                    </button>
                  </div>
                )}
                <p className="muted">
                  {action === "duplicate"
                    ? "Includes the current working copy. The source and its history stay in place."
                    : folder
                      ? "Creates a folder here."
                      : "Keep the same format. Rowbin will move the history and update links."}
                </p>
              </>
            )}
            <div className="modal-actions">
              <button className="rb-btn" type="button" disabled={busy} onClick={close}>
                Cancel
              </button>
              <button
                className={`rb-btn ${action === "trash" ? "danger" : "primary"}`}
                type="submit"
                disabled={
                  busy ||
                  (action !== "trash" &&
                    (!name.trim() || (!folder && name === original && dir === parentFolder(path))))
                }
              >
                {labels[action][1]}
              </button>
            </div>
          </form>
        )}
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}
function SelectedFiles({ wb, resource }: { wb: Workbench; resource: Resource }) {
  const paths = resource.paths;
  const [selected, choose] = useState(paths.length <= maxFiles ? paths : []);
  return (
    <Modal title="Selected files" close={wb.fileTools.close}>
      <div className="file-manager">
        <p>
          Manage a file or select up to {maxFiles} to organize together. A single connection must
          cover the selection.
        </p>
        <div className="folder-list">
          {paths.map((path) => {
            const checked = selected.includes(path);
            const item = { path, supported: readable(path) };
            return (
              <div key={path} className="file-entry">
                <label className="file-open" title={path}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!checked && selected.length >= maxFiles}
                    onChange={() =>
                      choose(checked ? selected.filter((v) => v !== path) : [...selected, path])
                    }
                  />
                  <ItemIcon item={item} />
                  <span className="ellipsis">{basename(path)}</span>
                  <small className="ellipsis">
                    <bdi>{parentFolder(path)}</bdi>
                  </small>
                </label>
                <IconButton
                  icon={Ellipsis}
                  label={`Manage ${basename(path)}`}
                  onClick={() => wb.fileTools.manage(item)}
                />
              </div>
            );
          })}
        </div>
        <div className="modal-actions">
          <span className="muted">{selected.length} selected</span>
          {!!selected.length && (
            <BatchActions wb={wb} paths={selected} context={resource.context} />
          )}
        </div>
      </div>
    </Modal>
  );
}
export function FileDialogs({ wb }: { wb: Workbench }) {
  const dialog = wb.fileTools.dialog;
  if (!dialog) return null;
  switch (dialog.type) {
    case "batch":
      return <BatchForm wb={wb} action={dialog.action} paths={dialog.paths} />;
    case "changeset":
      return <ChangeReview wb={wb} id={dialog.id} key={dialog.id} />;
    case "selection":
      return <SelectedFiles wb={wb} resource={dialog.resource} />;
    case "mkdir":
      return <Manage wb={wb} path={dialog.folder} folder />;
    case "manage":
      return <Manage wb={wb} path={dialog.item.path} />;
    case "add":
      return <AddFiles wb={wb} {...dialog} />;
    case "task":
    case "setup":
      return <AgentDialog wb={wb} dialog={dialog} />;
  }
}

function BatchActions({
  wb,
  paths,
  context,
}: {
  wb: Workbench;
  paths: string[];
  context?: string;
}) {
  const show = (action: "move" | "rename") => wb.fileTools.show({ type: "batch", action, paths });
  return (
    <>
      <button className="rb-btn" type="button" onClick={() => show("move")}>
        <FolderInput size={15} />
        Move
      </button>
      <button className="rb-btn" type="button" onClick={() => show("rename")}>
        <FilePenLine size={15} />
        Rename
      </button>
      <ResourceAction wb={wb} resource={selection(paths, context)} />
    </>
  );
}

// Range selection follows the visible order, including after filtering.
// Never apply a selection to folders or to local project references.
export function FolderRows({
  wb,
  items,
  openFolder,
  context,
}: {
  wb: Workbench;
  items: FileItem[];
  openFolder: (path: string) => void;
  context?: string;
}) {
  const [picked, select] = useState<string[]>([]);
  const [anchor, mark] = useState<string>();
  const files = items.filter((item) => !item.folder).map((item) => item.path);
  const selected = files.filter((path) => picked.includes(path));
  const all = selected.length === files.length;
  const toggle = (path: string, shift: boolean) => {
    const from = anchor ? files.indexOf(anchor) : -1;
    const at = files.indexOf(path);
    const range =
      shift && from !== -1 ? files.slice(Math.min(from, at), Math.max(from, at) + 1) : [path];
    const next = selected.includes(path)
      ? selected.filter((p) => !range.includes(p))
      : [...new Set([...selected, ...range])];
    if (next.length > maxFiles) {
      wb.say(`Select up to ${maxFiles} files at once.`);
      return;
    }
    select(next);
    mark(path);
  };
  return (
    <div className="folder-rows">
      {!!files.length && (
        <div className="select-files">
          <label>
            <input
              type="checkbox"
              aria-label="Select all files"
              checked={all}
              ref={(node) => {
                if (node) node.indeterminate = !!selected.length && !all;
              }}
              disabled={files.length > maxFiles && !selected.length}
              onChange={() => {
                select(all || files.length > maxFiles ? [] : files);
                mark(undefined);
              }}
            />
            {selected.length ? (
              <strong>{selected.length} selected</strong>
            ) : (
              plural(files.length, "file")
            )}
          </label>
          <span className="spacer" />
          {selected.length ? (
            <BatchActions wb={wb} paths={selected} context={context} />
          ) : files.length > maxFiles ? (
            <span>Choose up to {maxFiles} files</span>
          ) : null}
        </div>
      )}
      {items.map((item) => (
        <FileRow
          key={item.path}
          wb={wb}
          item={item}
          openFolder={openFolder}
          selected={selected.includes(item.path)}
          control={
            item.folder ? (
              <span className="selection-space" />
            ) : (
              <input
                aria-label={`Select ${basename(item.path)}`}
                type="checkbox"
                checked={selected.includes(item.path)}
                onChange={(event) => toggle(item.path, (event.nativeEvent as MouseEvent).shiftKey)}
              />
            )
          }
        />
      ))}
    </div>
  );
}
