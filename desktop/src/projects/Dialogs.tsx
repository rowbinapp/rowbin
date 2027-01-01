import { Turn } from "../Activity";
import { Loader, Modal } from "../ui";
import { Configure } from "./Configure";
import { Search, SourceDialog } from "./Evidence";
import { type ProjectSpace, useProjectData } from "./model";
import { Extract, Suggestion } from "./Plans";
import { RecordDetail } from "./RecordDetail";
import { FieldDialog, ViewDialog } from "./Schema";
import { WorkflowReview } from "./WorkflowReview";
import { Workflows } from "./Workflows";

function History({ hub }: { hub: ProjectSpace }) {
  const { data, error } = useProjectData<
    {
      seq: number;
      action: string;
      created: number;
      field?: string;
      file?: string;
      detail: unknown;
    }[]
  >("history", { project: hub.current?.id }, hub.current?.epoch);
  return (
    <Modal title="Project history" close={hub.close} wide>
      {error ? (
        <p role="alert">{error}</p>
      ) : !data ? (
        <Loader />
      ) : !data.length ? (
        <p>No changes yet.</p>
      ) : (
        data.map((item) => (
          <details key={item.seq} className="project-options">
            <summary>
              {new Date(item.created).toLocaleString()} · {item.action}{" "}
              {hub.current?.layout.fields.find((f) => f.id === item.field)?.label}
            </summary>
            {item.file && (
              <button
                type="button"
                className="link"
                onClick={() =>
                  hub.open({ type: "record", file: item.file ?? "", field: item.field })
                }
              >
                View record
              </button>
            )}
            <pre className="source-passage">{JSON.stringify(item.detail, null, 2)}</pre>
          </details>
        ))
      )}
    </Modal>
  );
}
export default function Dialogs({ hub }: { hub: ProjectSpace }) {
  const p = hub.current;
  const dialog = hub.modal;
  return (
    <>
      {dialog?.type === "create" && <Configure hub={hub} starter={dialog.starter} />}
      {dialog?.type === "search" && <Search hub={hub} project={dialog.project} />}
      {dialog?.type === "job" && (
        <Modal title="Project activity" close={hub.close} wide>
          <div className="project-job">
            <Turn key={dialog.id} wb={hub.wb} id={dialog.id} />
          </div>
        </Modal>
      )}
      {p && dialog && (
        <>
          {dialog.type === "settings" && <Configure hub={hub} project={p} />}
          {dialog.type === "view" && <ViewDialog hub={hub} project={p} {...dialog} />}
          {dialog.type === "field" && <FieldDialog hub={hub} project={p} field={dialog.field} />}
          {dialog.type === "extract" && <Extract hub={hub} project={p} {...dialog} />}
          {dialog.type === "history" && <History hub={hub} />}
          {dialog.type === "record" && <RecordDetail hub={hub} {...dialog} />}
          {dialog.type === "workflows" && (
            <Workflows key={p.id} hub={hub} project={p} create={dialog.create} />
          )}
          {dialog.type === "plan" &&
            (p.pending.some((item) => item.id === dialog.id && item.kind === "workflow") ? (
              <WorkflowReview key={dialog.id} hub={hub} project={p} run={dialog.id} />
            ) : (
              <Suggestion hub={hub} id={dialog.id} project={p} />
            ))}
        </>
      )}
      <SourceDialog hub={hub} />
    </>
  );
}
