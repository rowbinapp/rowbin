import {
  BookOpen,
  Check,
  Files,
  History,
  Inbox,
  Pause,
  Play,
  RefreshCw,
  Search,
  Settings2,
  Sparkles,
  Table2,
} from "lucide-react";
import { IconButton } from "../ui";
import type { Project, ProjectSpace } from "./model";
import { ProjectMark, ScanLabel } from "./Navigation";
import { Overview } from "./Overview";
import { Register } from "./Register";

const pages = [
  ["overview", "Overview", BookOpen],
  ["documents", "Documents", Files],
  ["register", "Register", Table2],
  ["review", "Review", Inbox],
] as const;
export default function ProjectPage({ hub, project }: { hub: ProjectSpace; project: Project }) {
  const overview = hub.page === "overview";
  const review = hub.page === "review";
  const indexing = ["indexing", "queued"].includes(project.state);
  const extractable = project.layout.fields.filter((field) => field.type !== "link");
  const refresh = review && project.changed > 0 && extractable.length > 0;
  return (
    <div className={`project-page ${overview ? "overview" : "database"}`}>
      <div className="project-tools rb-row">
        <button
          type="button"
          className="rb-row index-label"
          onClick={() => hub.open({ type: "settings" })}
        >
          <span className={`index-light ${project.state}`} />
          <ScanLabel item={project} />
        </button>
        {indexing && (
          <progress value={project.total ? project.progress : undefined} max={project.total || 1} />
        )}
        {project.paused ? (
          <IconButton label="Resume indexing" icon={Play} onClick={() => hub.run("resume")} />
        ) : indexing ? (
          <IconButton label="Pause indexing" icon={Pause} onClick={() => hub.run("pause")} />
        ) : (
          <IconButton label="Scan for changes" icon={RefreshCw} onClick={() => hub.run("index")} />
        )}
        {overview && (
          <span className="rb-row saved-label">
            {hub.draft ? (
              hub.conflict ? (
                "Not saved"
              ) : (
                "Saving…"
              )
            ) : (
              <>
                <Check size={12} />
                Saved locally
              </>
            )}
          </span>
        )}
        <span className="spacer" />
        <IconButton
          icon={Search}
          label="Search this project"
          onClick={() => hub.open({ type: "search", project: project.id })}
        />
        <IconButton
          icon={History}
          label="Project history"
          onClick={() => hub.open({ type: "history" })}
        />
        <IconButton
          icon={Settings2}
          label="Project settings"
          onClick={() => hub.open({ type: "settings" })}
        />
      </div>
      {project.message && (
        <div className="conflict" role="alert">
          <span>{project.message}</span>
          <button type="button" className="link" onClick={() => hub.open({ type: "settings" })}>
            Check folders
          </button>
        </div>
      )}
      <div className="project-body">
        <div className="project-title rb-row">
          <ProjectMark item={project} large />
          <h1 title={project.name}>{project.name}</h1>
          <span className="spacer" />
          <button
            type="button"
            className="rb-btn primary"
            disabled={!project.files}
            onClick={() =>
              hub.open({
                type: "extract",
                changedOnly: refresh,
                fields: refresh ? extractable.slice(0, 20) : undefined,
                view: hub.page === "register" ? hub.view : undefined,
              })
            }
          >
            <Sparkles size={14} />
            {refresh ? "Refresh fields" : "Extract fields"}
          </button>
        </div>
        <nav className="project-tabs" aria-label="Project pages">
          {pages.map(([page, name, Icon]) => (
            <button
              key={page}
              type="button"
              aria-current={hub.page === page ? "page" : undefined}
              onClick={() => hub.go(project.id, page)}
            >
              <Icon size={14} />
              {name}
              {page === "review" && project.review > 0 && (
                <span className="count">{project.review}</span>
              )}
            </button>
          ))}
        </nav>
        {project.errors > 0 && (
          <div className="project-warning rb-row">
            <span>
              {project.errors} {project.errors === 1 ? "file needs" : "files need"} attention.
            </span>
            <button className="link" type="button" onClick={() => hub.go(project.id, "documents")}>
              Inspect documents
            </button>
          </div>
        )}
        {overview ? (
          <Overview hub={hub} project={project} />
        ) : (
          <Register key={hub.page + hub.view} hub={hub} project={project} />
        )}
      </div>
    </div>
  );
}
