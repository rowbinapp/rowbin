import { Folder, FolderPlus, Pause, Play, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { asError, basename, chooseFolder, clientName, rpc } from "../bridge";
import { projectScope } from "../files/model";
import { OcrLanguagePicker } from "../OcrLanguages";
import { IconButton, Modal } from "../ui";
import { type Project, type ProjectSpace, projectCall } from "./model";
import { ScanLabel } from "./Navigation";

export function useAction() {
  const [error, fail] = useState("");
  const [pending, set] = useState(false);
  async function act(fn: () => Promise<unknown>) {
    if (pending) return;
    fail("");
    set(true);
    try {
      await fn();
    } catch (e) {
      fail(asError(e));
    } finally {
      set(false);
    }
  }
  return {
    act,
    pending,
    error: error ? (
      <p className="form-error project-error" role="alert">
        {error}
      </p>
    ) : null,
  };
}
type Candidate = {
  id: string;
  version: string;
  client: string;
  root: string;
  name: string;
  read: string;
  write: string;
};
export function Configure({
  hub,
  project,
  starter,
}: {
  hub: ProjectSpace;
  project?: Project;
  starter?: "invoices";
}) {
  const [invoice, chooseInvoice] = useState(starter === "invoices");
  const [name, write] = useState(project?.name ?? "");
  const [roots, folders] = useState(project?.roots ?? []);
  const [ignored, exclude] = useState(project?.ignored.join("\n") ?? "");
  const [languages, ocr] = useState(
    project?.layout.languages ?? hub.wb.settings?.ocrLanguages ?? "eng",
  );
  const [version] = useState(project?.version);
  const { act, error, pending } = useAction();
  const [available, setAvailable] = useState<{ roots: string[]; items: Candidate[] }>();
  const [selected, select] = useState<string[]>([]);
  const candidates = available?.roots === roots ? available.items : [];
  useEffect(() => {
    if (project || !roots.length) return;
    let alive = true;
    select([]);
    void rpc<Candidate[]>("shareCandidates", { roots })
      .then((items) => {
        if (alive) setAvailable({ roots, items });
      })
      .catch(() => {
        if (alive) setAvailable(undefined);
      });
    return () => {
      alive = false;
    };
  }, [project, roots]);
  async function add() {
    const folder = await chooseFolder();
    if (!folder || roots.includes(folder)) return;
    folders([...roots, folder]);
    if (!name) write(basename(folder));
  }
  async function save() {
    await hub.flush();
    const body = {
      roots,
      name: name.trim(),
      ignored: ignored
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
      languages,
    };
    const next = project
      ? await hub.call<Project>("configure", { ...body, version })
      : await projectCall<Project>("create", {
          ...body,
          starter: invoice ? "invoices" : undefined,
        });
    const notices: string[] = [];
    if (!project)
      for (const agent of candidates.filter((a) => selected.includes(a.id))) {
        try {
          await rpc("shareAddProject", { id: agent.id, version: agent.version, project: next.id });
          notices.push(`Restart ${clientName(agent.client)} to refresh project tools.`);
        } catch (e) {
          notices.push(`${clientName(agent.client)} could not be added. ${asError(e)}`);
        }
      }
    const page = invoice ? "register" : hub.landingPage;
    await hub.navigate(next.id, project ? hub.page : page, project ? hub.view : "all");
    if (!project && hub.active?.id === next.id) hub.wb.fileTools.suggest(projectScope(next));
    if (notices.length) hub.wb.say(notices.join(" "));
  }
  async function remove() {
    if (!project) return;
    const answer = await hub.wb.decide(
      "Remove project?",
      `Remove “${project.name}”, its index, page, register and project activity from this computer? Original files and file versions will stay in place.`,
      ["Cancel", "Remove project"],
    );
    if (answer !== "Remove project") return;
    await hub.call("remove", { confirm: true });
    hub.draft = undefined;
    await hub.navigate("", "home");
    await hub.refresh();
  }
  return (
    <Modal title={project ? "Project settings" : "New project"} close={hub.close}>
      <form
        className="project-form"
        onSubmit={(e) => {
          e.preventDefault();
          void act(save);
        }}
      >
        {!project && hub.wb.features.invoices && (
          <label className="project-field">
            Project starter
            <select
              value={invoice ? "invoices" : "blank"}
              onChange={(e) => chooseInvoice(e.target.value === "invoices")}
              disabled={pending}
            >
              <option value="blank">Blank project</option>
              <option value="invoices">Invoice register</option>
            </select>
            {invoice && (
              <small>
                Adds supplier, invoice number, invoice date, due date, total and currency. Enter
                values manually or preview extraction later.
              </small>
            )}
          </label>
        )}
        <label className="project-field">
          Project name
          <input
            placeholder={invoice ? "Vendor invoices" : "Supplier agreements"}
            maxLength={140}
            required
            value={name}
            onChange={(e) => write(e.target.value)}
          />
        </label>
        <div className="project-field">
          <span>Source folders</span>
          {roots.map((path) => (
            <div className="rb-row folder-root" key={path}>
              <Folder size={15} />
              <span className="ellipsis" title={path}>
                {path}
              </span>
              <div className="spacer" />
              <IconButton
                icon={X}
                label={`Remove folder ${basename(path)}`}
                onClick={() => folders(roots.filter((s) => s !== path))}
              />
            </div>
          ))}
          <button
            type="button"
            className="rb-btn pick-folder"
            onClick={() => act(add)}
            disabled={pending || roots.length === 12}
          >
            <FolderPlus size={15} />
            {roots.length ? "Add folder" : "Choose folder"}
          </button>
        </div>
        <p className="muted">
          Search and OCR run locally. Rowbin will check these folders for changes and suggest
          updates. Originals stay where they are.
        </p>
        {!!candidates.length && (
          <fieldset className="agent-project" disabled={pending}>
            <legend>Share project data with agents</legend>
            <p className="muted">
              Include the register and project page in selected MCP connections.
            </p>
            {candidates.map((a) => (
              <label key={a.id}>
                <input
                  type="checkbox"
                  checked={selected.includes(a.id)}
                  onChange={() =>
                    select(
                      selected.includes(a.id)
                        ? selected.filter((id) => id !== a.id)
                        : [...selected, a.id],
                    )
                  }
                />
                <span>
                  {clientName(a.client)} · {a.name}
                  <small>
                    {a.root} · Read: {a.read} · Change: {a.write}
                  </small>
                </span>
              </label>
            ))}
          </fieldset>
        )}
        <details className="project-options">
          <summary>Exclusions and OCR</summary>
          <label className="project-field">
            Ignore names or relative paths, one per line
            <textarea
              rows={3}
              placeholder="Archive"
              value={ignored}
              onChange={(e) => exclude(e.target.value)}
            />
          </label>
          <div className="project-field">
            <span>OCR languages</span>
            <OcrLanguagePicker
              compact
              selected={languages.split(",").filter(Boolean)}
              onChange={(next) => ocr(next.join(","))}
            />
          </div>
          {project && (
            <p>
              Removing or excluding a file also removes its indexed text and record. Changes to the
              source folders clear pending plans.
            </p>
          )}
        </details>
        {project && (
          <div className="project-options">
            <div className="rb-row">
              <strong>
                <ScanLabel item={project} />
              </strong>
              <span className="spacer" />
              <button
                type="button"
                className="rb-btn"
                disabled={pending}
                onClick={() => act(() => hub.status(project.paused ? "resume" : "pause"))}
              >
                {project.paused ? (
                  <>
                    <Play size={13} />
                    Resume
                  </>
                ) : (
                  <>
                    <Pause size={13} />
                    Pause
                  </>
                )}
              </button>
              <button
                type="button"
                className="rb-btn"
                disabled={pending}
                onClick={() => act(() => hub.status("index", { rebuild: true }))}
              >
                <RefreshCw size={13} />
                Rebuild
              </button>
            </div>
            <small>
              Project ID <code>{project.id}</code>
            </small>
          </div>
        )}
        {error}
        <div className="modal-actions">
          {project && (
            <button
              type="button"
              className="rb-btn danger"
              onClick={() => act(remove)}
              disabled={pending}
            >
              <Trash2 size={13} />
              Remove
            </button>
          )}
          <button type="button" className="rb-btn" onClick={hub.close}>
            Cancel
          </button>
          <button
            className="rb-btn primary"
            type="submit"
            disabled={pending || !roots.length || !name.trim()}
          >
            {project ? (
              "Save changes"
            ) : (
              <>
                <Plus size={14} />
                Create project
              </>
            )}
          </button>
        </div>
      </form>
    </Modal>
  );
}
