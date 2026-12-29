import {
  ArrowRight,
  BookOpen,
  ChartColumn,
  ChevronRight,
  Files,
  FolderClosed,
  FolderPlus,
  House,
  Inbox as InboxIcon,
  Layers3,
  LockKeyhole,
  Plus,
  ReceiptText,
  Search,
  SlidersHorizontal,
  Table2,
} from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { shortcut } from "../platform";
import { IconButton } from "../ui";
import type { ActivityFeed } from "../useActivityFeed";
import type { Workbench } from "../workbench";
import type { Page, Summary } from "./model";

function hue(value: string) {
  return Array.from(value).reduce((h, c) => h + c.charCodeAt(0), 0) % 5;
}
export function ProjectMark({ item, large = false }: { item: Summary; large?: boolean }) {
  return (
    <span
      className={`project-mark tone-${hue(item.name)} ${large ? "large" : ""}`}
      aria-hidden="true"
    >
      <FolderClosed size={large ? 23 : 15} fill="currentColor" />
    </span>
  );
}
export function ScanLabel({ item }: { item: Summary }) {
  if (item.paused) return <>Paused</>;
  if (item.state === "queued") return <>Waiting to index</>;
  if (item.state === "indexing")
    return <>Indexing {item.total > 0 ? `${item.progress} / ${item.total}` : "…"}</>;
  if (item.state === "error") return <>Index needs attention</>;
  return (
    <>
      {item.files.toLocaleString()} {item.files === 1 ? "document" : "documents"}
    </>
  );
}

const pages = [
  ["overview", "Overview", BookOpen],
  ["documents", "Documents", Files],
  ["register", "Register", Table2],
  ["review", "Review", InboxIcon],
] as const;

export function projectPages(wb: Workbench) {
  return pages.filter(([page]) => page !== "register" || wb.features.register);
}

export function ProjectNavigation({ wb }: { wb: Workbench }) {
  const hub = wb.projects;
  const [collapsed, fold] = useState(false);
  const current = hub.current;
  const active = hub.active;
  const line = (
    page: Page,
    name: string,
    Icon: typeof House,
    click: () => void,
    count?: number,
  ) => {
    const selected = !wb.active && hub.page === page;
    return (
      <button
        type="button"
        className={`explorer-line ${selected ? "selected" : ""}`}
        onClick={click}
        aria-current={selected ? "page" : undefined}
      >
        <Icon size={16} />
        {name}
        {!!count && <span className="count">{count}</span>}
      </button>
    );
  };
  return (
    <nav className="project-navigation" aria-label="Workspace navigation">
      {line("home", "Home", House, hub.home)}
      <button type="button" className="explorer-line" onClick={() => hub.open({ type: "search" })}>
        <Search size={16} />
        Search<kbd>{shortcut("K")}</kbd>
      </button>
      {wb.features.charts && (
        <button
          type="button"
          className="explorer-line"
          onClick={() => wb.openChart({ library: true })}
        >
          <ChartColumn size={16} />
          Charts
        </button>
      )}
      {line("inbox", "Review inbox", InboxIcon, hub.inbox, hub.count + wb.reviewCount)}
      <div className="rb-row side-heading">
        <button
          type="button"
          className="fold"
          aria-expanded={!collapsed}
          onClick={() => fold(!collapsed)}
        >
          <ChevronRight size={13} />
          Projects
        </button>
        <IconButton
          label="Create project"
          icon={Plus}
          onClick={() => hub.open({ type: "create" })}
        />
      </div>
      {!collapsed && (
        <>
          {hub.list.map((item) => (
            <div key={item.id} className="project-item">
              <button
                type="button"
                className={`explorer-line project-line ${current?.id === item.id ? "opened" : ""}`}
                title={item.name}
                onClick={() => hub.go(item.id)}
              >
                <ProjectMark item={item} />
                <span className="ellipsis">{item.name}</span>
                {item.state === "indexing" ? (
                  <span className="spinner" />
                ) : item.id !== current?.id && item.review > 0 ? (
                  <span className="count">{item.review}</span>
                ) : null}
              </button>
              {item.id === current?.id && (
                <div className="project-children">
                  {projectPages(wb).map(([page, name, Icon]) => {
                    const selected =
                      active && hub.page === page && (page !== "register" || hub.view === "all");
                    return (
                      <button
                        type="button"
                        key={page}
                        className={`explorer-line ${selected ? "selected" : ""}`}
                        aria-current={selected ? "page" : undefined}
                        onClick={() => hub.go(item.id, page)}
                      >
                        <Icon size={14} />
                        {name}
                        {page === "review" && item.review > 0 && (
                          <span className="count">{item.review}</span>
                        )}
                      </button>
                    );
                  })}
                  {wb.features.register &&
                    current.layout.views.map((view) => (
                      <button
                        type="button"
                        key={view.id}
                        className={`explorer-line ${active && hub.page === "register" && hub.view === view.id ? "selected" : ""}`}
                        onClick={() => hub.go(item.id, "register", view.id)}
                      >
                        <SlidersHorizontal size={14} />
                        <span className="ellipsis">{view.name}</span>
                      </button>
                    ))}
                </div>
              )}
            </div>
          ))}
          {!hub.list.length && (
            <button
              type="button"
              className="explorer-line add-project"
              onClick={() => hub.open({ type: "create" })}
            >
              <FolderPlus size={16} />
              New project
            </button>
          )}
        </>
      )}
    </nav>
  );
}

export function ProjectHome({ wb }: { wb: Workbench }) {
  const hub = wb.projects;
  const start = () => hub.open({ type: "create" });
  return (
    <>
      <div className="rb-row home-section">
        <h2>
          <Layers3 size={16} />
          Projects
        </h2>
        <div className="spacer" />
        {wb.features.invoices && wb.workspace.format !== "invoices" && (
          <button
            type="button"
            className="link rb-row"
            onClick={() => hub.open({ type: "create", starter: "invoices" })}
          >
            <ReceiptText size={14} /> New invoice register
          </button>
        )}
        {!!hub.list.length && wb.workspace.format !== "coordination" && (
          <button type="button" className="link rb-row" onClick={start}>
            <Plus size={13} />
            New project
          </button>
        )}
      </div>
      {hub.list.length ? (
        <div className="project-shelf">
          {hub.list.map((item) => (
            <button
              type="button"
              className="project-card"
              key={item.id}
              onClick={() => hub.go(item.id)}
            >
              <ProjectMark item={item} large />
              <span className="project-card-title ellipsis">{item.name}</span>
              <span className="rb-row muted">
                <ScanLabel item={item} />
                {item.review > 0 && <span className="count">{item.review} to review</span>}
              </span>
            </button>
          ))}
        </div>
      ) : (
        <button type="button" className="project-invite" onClick={start}>
          <span className="paper-art" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span>
            <strong>Turn a folder into a project</strong>
            <span className="muted">
              {wb.features.register
                ? "Search documents, build a table and check every value against its source."
                : "Search across documents and scanned pages, then jump to the original passage."}
            </span>
            <span className="local-caption">
              <LockKeyhole size={12} />
              Indexed on this computer
            </span>
          </span>
          <span className="rb-btn">
            New project
            <ArrowRight size={14} />
          </span>
        </button>
      )}
    </>
  );
}

const ReviewQueue = lazy(async () => ({ default: (await import("../AgentActivity")).ReviewQueue }));
export function Inbox({ wb, feed }: { wb: Workbench; feed?: ActivityFeed }) {
  const hub = wb.projects;
  const pending = hub.list.filter((p) => p.review > 0);
  return (
    <div className="home">
      <div className="start inbox-page">
        <div className="welcome-row">
          <div>
            <h1>Review inbox</h1>
            <p className="muted">Review file edits, agent requests and project updates.</p>
          </div>
        </div>
        {wb.reviewCount > 0 && (
          <Suspense fallback={null}>
            <ReviewQueue wb={wb} feed={feed} />
          </Suspense>
        )}
        {pending.map((item) => (
          <button
            className="home-file"
            key={item.id}
            type="button"
            onClick={() => hub.go(item.id, "review")}
          >
            <ProjectMark item={item} />
            <span className="ellipsis">{item.name}</span>
            <span className="spacer" />
            <small>{item.plans > 0 ? `${item.plans} pending suggestions` : ""}</small>
            <span className="count">{item.review} to review</span>
            <ChevronRight size={14} />
          </button>
        ))}
        {!pending.length && !wb.reviewCount && (
          <div className="project-empty">
            <InboxIcon size={28} />
            <h3>All caught up</h3>
            <p>New documents, changes and suggestions will appear here.</p>
          </div>
        )}
      </div>
    </div>
  );
}
