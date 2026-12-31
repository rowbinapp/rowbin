import "./changes.css";
import { ArrowRight, FolderOpen } from "lucide-react";
import { useState } from "react";
import { asError, basename, chooseFolder } from "../bridge";
import { childPath, parentFolder } from "../platform";
import { Modal } from "../ui";
import type { Workbench } from "../workbench";
import { changes, type Operation, plural } from "./changes";

type Rule = { prefix: string; suffix: string; find: string; replace: string; number: boolean };
const initial: Rule = { prefix: "", suffix: "", find: "", replace: "", number: false };

function renamed(name: string, rule: Rule, number: number) {
  const pos = name.lastIndexOf(".");
  const stem = pos > 0 ? name.slice(0, pos) : name;
  const extension = pos > 0 ? name.slice(pos) : "";
  const changed = rule.find ? stem.split(rule.find).join(rule.replace) : stem;
  const sequence = rule.number ? ` ${String(number).padStart(2, "0")}` : "";
  const result = rule.prefix + changed + rule.suffix + sequence;
  if (!result.trim()) throw Error("Enter a name before the file extension.");
  return result + extension;
}

function draft(paths: string[], rule: Rule, folder?: string, subfolder = "") {
  const operations: Operation[] = [];
  let destination = folder;
  if (destination && subfolder) {
    for (const segment of subfolder.split("/")) destination = childPath(destination, segment);
    operations.push({ type: "mkdir", path: destination });
  }
  const preview = paths.map((path, i) => {
    const from = basename(path);
    const name = folder ? from : renamed(from, rule, i + 1);
    const to = childPath(destination ?? parentFolder(path), name);
    if (to !== path) operations.push({ type: "move", path, to });
    return { path, from, to: folder ? to : name, unchanged: path === to };
  });
  return { operations, preview };
}

export function BatchForm({
  wb,
  action,
  paths,
}: {
  wb: Workbench;
  action: "move" | "rename";
  paths: string[];
}) {
  const [rule, edit] = useState(initial);
  const [folder, choose] = useState(parentFolder(paths[0]));
  const [subfolder, name] = useState("");
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const move = action === "move";
  const title = `${move ? "Move" : "Rename"} ${plural(paths.length, "file")}`;
  let result: ReturnType<typeof draft> | undefined;
  let invalid = "";
  try {
    result = draft(paths, rule, move ? folder : undefined, subfolder);
  } catch (e) {
    invalid = asError(e);
  }
  async function pick() {
    try {
      const path = await chooseFolder();
      if (path) {
        choose(path);
        fail("");
      }
    } catch (e) {
      fail(asError(e));
    }
  }
  async function review() {
    if (!result || busy) return;
    wait(true);
    fail("");
    try {
      const sources = new Set(paths);
      for (const doc of wb.tabs) if (sources.has(doc.path)) await doc.settle();
      const set = await changes("plan", { plan: { title, operations: result.operations } });
      wb.fileTools.show({ type: "changeset", id: set.id });
      void wb.inbox().catch(wb.report);
    } catch (e) {
      fail(asError(e));
      wait(false);
    }
  }
  const input = (key: keyof Omit<Rule, "number">, label: string, placeholder: string) => (
    <label>
      {label}
      <input
        type="text"
        placeholder={placeholder}
        value={rule[key]}
        onChange={(event) => {
          edit({ ...rule, [key]: event.target.value });
          fail("");
        }}
      />
    </label>
  );
  return (
    <Modal
      title={title}
      close={() => {
        if (!busy) wb.fileTools.close();
      }}
      wide
    >
      <form
        className="change-form"
        onSubmit={(e) => {
          e.preventDefault();
          void review();
        }}
      >
        <fieldset disabled={busy} className="change-controls">
          {move ? (
            <>
              <div className="target-folder">
                <span>Destination</span>
                <div className="rb-row">
                  <bdi className="ellipsis" title={folder}>
                    {folder}
                  </bdi>
                  <button className="rb-btn" type="button" onClick={() => void pick()}>
                    <FolderOpen size={15} /> Choose folder
                  </button>
                </div>
              </div>
              <label>
                New subfolder (optional)
                <input
                  type="text"
                  value={subfolder}
                  placeholder="Invoices/December"
                  onChange={(e) => {
                    name(e.target.value);
                    fail("");
                  }}
                />
              </label>
            </>
          ) : (
            <>
              {input("prefix", "Prefix", "Add before name")}
              {input("suffix", "Suffix", "Add after name")}
              {input("find", "Find", "Exact text")}
              {input("replace", "Replace with", "Leave empty to remove")}
              <div className="number-choice">
                <label>
                  <input
                    type="checkbox"
                    checked={rule.number}
                    onChange={(e) => edit({ ...rule, number: e.target.checked })}
                  />
                  Add numbering (01, 02, …)
                </label>
                <span>File extensions stay the same.</span>
              </div>
            </>
          )}
        </fieldset>
        {result && (
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Long previews must support keyboard scrolling.
          <section className="change-table" aria-label="Name preview" tabIndex={0}>
            <div className="name-pair pair-head">
              <span>Current name</span>
              <span />
              {move ? "Destination" : "New name"}
            </div>
            {result.preview.map((row) => (
              <div key={row.path} className="name-pair" data-unchanged={row.unchanged}>
                <bdi title={row.path}>{row.from}</bdi>
                <ArrowRight size={14} />
                <bdi title={row.to}>{row.to}</bdi>
              </div>
            ))}
          </section>
        )}
        {(error || invalid) && (
          <p role="alert" className="form-error">
            {invalid || error}
          </p>
        )}
        <div className="modal-actions">
          <span className="muted" role="status">
            {busy
              ? "Checking files…"
              : result?.operations.length
                ? plural(result.operations.filter((row) => row.type === "move").length, "file") +
                  " will change"
                : "No changes yet"}
          </span>
          <span className="spacer" />
          <button className="rb-btn" disabled={busy} type="button" onClick={wb.fileTools.close}>
            Cancel
          </button>
          <button
            className="rb-btn primary"
            type="submit"
            disabled={!result?.operations.length || busy}
          >
            Review changes
          </button>
        </div>
      </form>
    </Modal>
  );
}
