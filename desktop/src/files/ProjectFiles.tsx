import { ArrowUp, Copy, FolderPlus, Link2, Unlink } from "lucide-react";
import { useState } from "react";
import { asError, basename, type FileItem } from "../bridge";
import { parentFolder, pathInside } from "../platform";
import { type Project, type ProjectSpace, projectCall, useProjectData } from "../projects/model";
import { IconButton, Modal } from "../ui";
import type { Workbench } from "../workbench";
import { ResourceButton, useGrants } from "./AgentHandoff";
import { FolderRows } from "./Manage";
import { type Link, projectScope, selection } from "./model";

export function ProjectFiles({ hub, project }: { hub: ProjectSpace; project: Project }) {
  const wb = hub.wb;
  const tools = wb.fileTools;
  const shares = useGrants(wb);
  const [location, set] = useState(project.roots[0]);
  const root =
    project.roots.find((r) => r === location || pathInside(location, r)) ?? project.roots[0];
  const path = location === root || pathInside(location, root) ? location : root;
  const refs = useProjectData<Link[]>("references", { project: project.id }, tools.revision);
  const folder = useProjectData<FileItem[]>(
    "folder",
    { project: project.id, path },
    tools.revision + project.scanned,
  );
  const unlink = (link: Link) =>
    wb.run(async () => {
      const answer = await wb.decide(
        "Remove local link?",
        "The original file will stay where it is.",
        ["Cancel", "Remove link"],
      );
      if (answer !== "Remove link") return;
      await projectCall("unlinkFile", { project: project.id, fileId: link.fileId });
      if (tools.offer?.paths.includes(link.path)) tools.suggest();
      await tools.refresh();
    });
  return (
    <div className="project-files">
      {!!refs.data?.length && (
        <section className="private-links">
          <h2>
            <Link2 size={15} />
            Local links
          </h2>
          <p className="muted">
            These links stay outside project search and project sharing. Each file follows its own
            folder permissions.
          </p>
          {refs.data.map((link) => (
            <div className="private-link" key={link.fileId}>
              <button
                type="button"
                className="linked-name"
                disabled={!link.available}
                title={link.path}
                onClick={() => wb.open([link.path])}
              >
                <strong className="ellipsis">{basename(link.path)}</strong>
                <small className="ellipsis">
                  {link.available ? parentFolder(link.path) : "File unavailable"}
                </small>
              </button>
              {link.available && (
                <>
                  <button
                    type="button"
                    className="rb-btn"
                    onClick={() => tools.show({ type: "add", project, paths: [link.path], link })}
                  >
                    <Copy size={14} />
                    Copy into project
                  </button>
                  {!tools.offer?.paths.includes(link.path) && (
                    <ResourceButton
                      shares={shares}
                      wb={wb}
                      resource={selection([link.path], project.id)}
                    />
                  )}
                </>
              )}
              <IconButton
                label={`Remove link to ${basename(link.path)}`}
                icon={Unlink}
                onClick={() => unlink(link)}
              />
            </div>
          ))}
        </section>
      )}
      <section>
        <div className="file-toolbar">
          {path !== root && (
            <IconButton
              label="Up one folder"
              icon={ArrowUp}
              onClick={() => set(parentFolder(path))}
            />
          )}
          {project.roots.length > 1 ? (
            <select value={root} aria-label="Project folder" onChange={(e) => set(e.target.value)}>
              {project.roots.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          ) : (
            <h2 title={root} className="ellipsis">
              {basename(root)}
            </h2>
          )}
          <span className="spacer" />
          <button
            type="button"
            className="rb-btn"
            onClick={() => tools.show({ type: "mkdir", folder: path })}
          >
            <FolderPlus size={15} />
            New folder
          </button>
          {tools.offer?.context !== project.id && (
            <ResourceButton shares={shares} wb={wb} resource={projectScope(project)} />
          )}
        </div>
        <p dir="ltr" className="muted ellipsis" title={path}>
          {path}
        </p>
        {(refs.error || folder.error) && (
          <p role="alert" className="form-error">
            {refs.error || folder.error}
          </p>
        )}
        <FolderRows
          key={JSON.stringify([project.id, path, tools.selectionEpoch])}
          wb={wb}
          items={folder.data ?? []}
          openFolder={set}
          context={project.id}
        />
        {folder.data?.length === 0 && <p className="empty-directory">No files in this folder.</p>}
      </section>
    </div>
  );
}

type Added = { path: string; linked: boolean; copied: boolean };
export function AddFiles({
  wb,
  project,
  paths,
  link,
}: {
  wb: Workbench;
  project: Project;
  paths: string[];
  link?: Link;
}) {
  const tools = wb.fileTools;
  const [copy, change] = useState(!!link || !!wb.settings?.copyOnAdd);
  const [root, choose] = useState(project.roots.length === 1 ? project.roots[0] : "");
  const [remaining, queue] = useState(paths);
  const [completed, done] = useState<Added[]>([]);
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const close = () => {
    if (!busy) tools.close();
  };
  const submit = async () => {
    wait(true);
    fail("");
    const added = [...completed];
    const pending = [...remaining];
    try {
      for (const path of remaining) {
        const inside = project.roots.some((r) => pathInside(path, r));
        const copying = copy && (!inside || !!link);
        const status = copying ? await tools.status(path) : undefined;
        const item = await projectCall<Added>("addFile", {
          project: project.id,
          path,
          copy: copying,
          copyTo: copying ? root : undefined,
          replaceLink: link?.fileId,
          revision: status?.revision,
        });
        added.push(item);
        pending.shift();
      }
      tools.close();
      await wb.projects.navigate(project.id, "files");
      tools.suggest(
        selection(
          added.map((v) => v.path),
          project.id,
        ),
      );
      await tools.refresh();
    } catch (e) {
      done(added);
      queue(pending);
      if (added.length) void tools.refresh().catch(wb.report);
      fail(asError(e));
    } finally {
      wait(false);
    }
  };
  return (
    <Modal title={link ? "Copy into project" : "Add files"} close={close}>
      <form
        className="project-add"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <strong className="ellipsis">{project.name}</strong>
        <ul>
          {remaining.map((path) => (
            <li title={path} key={path} className="ellipsis">
              {basename(path)}
            </li>
          ))}
        </ul>
        {!link && (
          <fieldset disabled={busy}>
            <legend>Files outside project folders</legend>
            <label>
              <input type="radio" name="method" onChange={() => change(false)} checked={!copy} />
              Link in place
            </label>
            <p>Keep the original where it is. No new folder access or project indexing.</p>
            <label>
              <input type="radio" name="method" onChange={() => change(true)} checked={copy} />
              Copy into project
            </label>
            <p>Save a separate copy in a project folder. Existing files stay untouched.</p>
          </fieldset>
        )}
        {copy && (
          <>
            <label className="file-field">
              Destination folder
              <select value={root} required onChange={(e) => choose(e.target.value)}>
                <option value="" disabled>
                  Choose a folder
                </option>
                {project.roots.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
            <p className="muted">
              Copies follow existing project and folder permissions. Connected agents may see them.
              {link ? " The local link will be removed." : ""}
            </p>
          </>
        )}
        {!!completed.length && (
          <p>{completed.length} added. Only unfinished files will be retried.</p>
        )}
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button className="rb-btn" type="button" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button
            className="rb-btn primary"
            type="submit"
            disabled={busy || (copy && !root) || !remaining.length}
          >
            {busy ? "Adding…" : link ? "Copy file" : "Add files"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
