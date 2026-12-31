import { ClipboardList, Plug } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { AgentSetup } from "../AgentSetup";
import { readable, rpc } from "../bridge";
import type { List, Share } from "../Connections";
import { CopyTask } from "../CopyTask";
import { pathInside } from "../platform";
import { type Project, projectCall } from "../projects/model";
import { Modal } from "../ui";
import type { Workbench } from "../workbench";
import { maxFiles } from "./changes";
import type { FileDialog, Resource } from "./model";

function covers(grant: Share, resource: Resource) {
  if (resource.project)
    return grant.projects.includes(resource.project) && grant.policy.projectRead !== "deny";
  return (
    resource.paths.length > 0 &&
    resource.paths.length <= maxFiles &&
    grant.policy.read !== "deny" &&
    resource.paths.every(
      (path) => pathInside(path, grant.root) && (readable(path) || grant.otherFiles),
    )
  );
}

// Project lists look up permissions once, even with many local links.
export function useGrants(wb: Workbench) {
  const editing = wb.fileTools.dialog?.type === "setup" || wb.preferences === "access";
  const [shares, update] = useState<Share[]>();
  useEffect(() => {
    if (editing) {
      update(undefined);
      return;
    }
    let active = true;
    void rpc<List>("shareList").then(
      (list) => {
        if (active) update(list.items);
      },
      () => {
        if (active) update([]);
      },
    );
    return () => {
      active = false;
    };
  }, [editing]);
  return shares;
}

type ActionProps = { wb: Workbench; resource: Resource; primary?: boolean };
export function ResourceAction(props: ActionProps) {
  const shares = useGrants(props.wb);
  return <ResourceButton {...props} shares={shares} />;
}

// Suggestions never create or extend grants. CopyTask checks the exact
// connection version and source revisions again just before copying.
export function ResourceButton({
  wb,
  resource,
  primary = false,
  shares,
}: ActionProps & { shares: Share[] | undefined }) {
  if (resource.paths.length > maxFiles)
    return (
      <button
        className="rb-btn"
        type="button"
        onClick={() => wb.fileTools.show({ type: "selection", resource })}
      >
        <ClipboardList size={15} /> Choose files for task
      </button>
    );
  const grants = (shares ?? []).filter((grant) => covers(grant, resource));
  const task = grants.length > 0;
  const Icon = task ? ClipboardList : Plug;
  return (
    <button
      type="button"
      disabled={!shares}
      className={primary ? "rb-btn primary" : "rb-btn"}
      onClick={() =>
        wb.fileTools.show(task ? { type: "task", resource, grants } : { type: "setup", resource })
      }
    >
      <Icon size={15} />
      {task ? "Prepare task" : "Connect an agent"}
    </button>
  );
}

export function AgentOffer({ wb }: { wb: Workbench }) {
  const offer = wb.fileTools.offer;
  if (!offer || wb.setupStep) return null;
  if (
    wb.active
      ? !offer.paths.includes(wb.active.path)
      : offer.context
        ? wb.projects.active?.id !== offer.context
        : wb.projects.page !== "home"
  )
    return null;
  return (
    <section className="agent-offer" aria-label="Work with an agent">
      <div>
        <strong className="ellipsis" title={offer.label}>
          {offer.label}
        </strong>
        <span>
          {offer.project
            ? "Choose what your agent can access in this project."
            : "Use a connected agent or review folder access first."}
        </span>
      </div>
      <ResourceAction wb={wb} resource={offer} primary />
      <button className="link" type="button" onClick={() => wb.fileTools.suggest()}>
        Not now
      </button>
    </section>
  );
}

export function AgentDialog({
  wb,
  dialog,
}: {
  wb: Workbench;
  dialog: Extract<FileDialog, { type: "setup" | "task" }>;
}) {
  const tools = wb.fileTools;
  const { resource } = dialog;
  const [goal, setGoal] = useState("");
  const scope = useCallback(async () => {
    if (resource.project) {
      const p = await projectCall<Project>("get", { project: resource.project });
      return { project: p.id, projectVersion: p.version, epoch: p.epoch };
    }
    const sources = [];
    for (const path of resource.paths) {
      const { revision } = await tools.status(path);
      sources.push({ path, revision });
    }
    return { sources };
  }, [resource, tools]);
  if (dialog.type === "setup")
    return (
      <Modal title="Connect an agent" close={tools.close} wide>
        <AgentSetup
          wb={wb}
          initialRoot={resource.roots.length === 1 ? resource.roots[0] : ""}
          project={resource.project}
          otherTypes={resource.paths.some((path) => !readable(path))}
          selectionRoots={resource.roots}
          close={tools.close}
        />
      </Modal>
    );
  return (
    <Modal title="Prepare task" close={tools.close} wide>
      <div className="task-form file-task">
        <p className="muted">
          Only a task description and checked references will go to the clipboard. Nothing is sent
          automatically.
        </p>
        <strong>{resource.label}</strong>
        <label className="file-field">
          Task instructions
          <textarea
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder={
              resource.project
                ? "Summarize records that need review."
                : "Suggest clearer names and group these files by type."
            }
            rows={3}
          />
        </label>
        <CopyTask
          wb={wb}
          action={resource.project ? "ask" : "organize"}
          grants={dialog.grants}
          scope={scope}
          goal={goal.trim()}
          ready={!!goal.trim()}
          settings={() => {
            tools.close();
            wb.configure("access");
          }}
          onCopied={() => {
            tools.close();
            tools.suggest();
          }}
        />
      </div>
    </Modal>
  );
}
