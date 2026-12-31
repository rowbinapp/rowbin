import { shortcut } from "./platform";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./workspace.css";
import { Calculation } from "./Calculation";
import "./projects/projects.css";
import {
  Activity,
  AlertCircle,
  Check,
  ChevronDown,
  Download,
  Ellipsis,
  GitPullRequestArrow,
  HardDrive,
  History,
  PanelLeft,
  Plus,
  Save,
  X,
  Zap,
} from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import logo from "../icon.svg";
import { AgentOffer } from "./files/AgentHandoff";
import { FileDialogs } from "./files/Manage";
import "./files/files.css";
import { Home, NewFile, SideBar } from "./Files";
import { Inbox, ProjectMark } from "./projects/Navigation";
import { Review } from "./Results";
import type { Session } from "./session";
import { Boundary, FileIcon, formatBytes, IconButton, Loader, Modal } from "./ui";
import { useActivityFeed } from "./useActivityFeed";
import { Workbench } from "./workbench";

const Charts = lazy(() => import("./ChartBrowser"));
const ProjectPage = lazy(() => import("./projects/ProjectPage"));
const Dialogs = lazy(() => import("./projects/Dialogs"));
const TextEditor = lazy(() => import("./editors/TextEditor"));
const CsvEditor = lazy(() => import("./editors/CsvEditor"));
const DocumentEditor = lazy(() => import("./editors/DocumentEditor"));
const WorkbookEditor = lazy(() => import("./editors/WorkbookEditor"));
const Preferences = lazy(() => import("./Preferences"));
const VersionHistory = lazy(() => import("./VersionHistory"));
const Actions = lazy(() => import("./Actions"));
const AgentActivity = lazy(() => import("./AgentActivity"));
const DatasetViewer = lazy(() => import("./editors/DatasetViewer"));
const editors = {
  parquet: DatasetViewer,
  pdf: lazy(() => import("./editors/PdfReader")),
  docx: DocumentEditor,
  xlsx: WorkbookEditor,
  md: TextEditor,
  txt: TextEditor,
  csv: CsvEditor,
};

const wb = new Workbench();
function fileMenu() {
  wb.menu = true;
  wb.notify();
}
function shortcuts(e: KeyboardEvent) {
  if (!(e.metaKey || e.ctrlKey) || document.querySelector("dialog[open]")) return;
  const key = e.key.toLowerCase();
  if (
    ![
      "k",
      "s",
      "o",
      "n",
      "w",
      ",",
      "j",
      "\\",
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
      "9",
    ].includes(key)
  )
    return;
  if (key === "1" || /^[2-9]$/.test(key)) {
    const next = wb.tabs[Number(key) - 1];
    if (!next) return;
    wb.select(next);
  }
  if (key === "w" && !wb.active) return;
  e.preventDefault();
  e.stopPropagation();
  if (key === "k") wb.projects.open({ type: "search" });
  if (key === "s") {
    if (wb.projects.active) void wb.run(wb.projects.flush);
    else void wb.save(wb.active, e.shiftKey);
  }
  if (key === "o") {
    if (e.shiftKey) void wb.run(() => wb.folder());
    else void wb.openFiles();
  }
  if (key === "n") fileMenu();
  if (key === "w" && wb.active) void wb.close(wb.active);
  if (key === ",") wb.configure("providers");
  if (key === "j") {
    if (e.shiftKey) wb.toggleActivity();
    else wb.launch();
  }
  if (key === "\\") wb.toggleSide();
}
function Header() {
  const tabs = useRef<HTMLDivElement>(null);
  const activeId = wb.active?.id;
  useEffect(() => {
    if (activeId)
      tabs.current
        ?.querySelector("[aria-current]")
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeId]);
  return (
    <header className="app-header">
      <div className={`identity ${wb.explorerVisible ? "expanded" : ""}`}>
        <button title="Workspace" type="button" className="wordmark" onClick={wb.projects.home}>
          <img alt="" src={logo} width="27" height="27" />
          Rowbin
        </button>
        <IconButton
          icon={PanelLeft}
          label="Toggle file explorer"
          pressed={wb.explorerVisible}
          onClick={wb.toggleSide}
        />
      </div>
      <div className="file-tabs" ref={tabs}>
        {wb.projects.current && (
          <button
            type="button"
            className={`project-tab ${!wb.active ? "selected" : ""}`}
            onClick={() =>
              wb.projects.go(wb.projects.current?.id ?? "", wb.projects.page, wb.projects.view)
            }
          >
            <ProjectMark item={wb.projects.current} />
            <span className="ellipsis">{wb.projects.current.name}</span>
          </button>
        )}
        {wb.tabs.map((doc) => (
          <div className={`file-tab ${wb.active === doc ? "active" : ""}`} key={doc.id}>
            <button
              type="button"
              title={doc.path}
              aria-current={wb.active === doc ? "page" : undefined}
              onClick={() => wb.select(doc)}
            >
              <FileIcon kind={doc.meta.kind} />
              <span className="ellipsis">{doc.meta.name}</span>
            </button>
            <button
              type="button"
              className={`close-tab ${doc.dirty ? "changed" : ""}`}
              title={`Close ${doc.meta.name}`}
              aria-label={`Close ${doc.meta.name}`}
              onClick={() => wb.close(doc)}
            >
              <X size={14} />
            </button>
          </div>
        ))}
        <IconButton icon={Plus} label="Create file" onClick={fileMenu} />
      </div>
      <div className="header-buttons">
        {wb.active && (
          <IconButton
            icon={Ellipsis}
            label={`Manage ${wb.active.meta.name}`}
            onClick={() => {
              if (wb.active) wb.fileTools.manage({ path: wb.active.path, supported: true });
            }}
          />
        )}
        {wb.active?.meta.kind === "pdf" || wb.active?.meta.readOnly ? (
          <button
            type="button"
            title={
              wb.active.meta.readOnly
                ? `Export current view as CSV (${shortcut("S")})`
                : `Export PDF (${shortcut("S")})`
            }
            className="rb-btn"
            onClick={() => wb.save()}
          >
            <Download size={15} />
            {wb.active.meta.readOnly ? "Export CSV" : "Export"}
          </button>
        ) : (
          wb.active && (
            <>
              <IconButton
                icon={History}
                label="Version history"
                onClick={() => {
                  if (wb.active) wb.showHistory(wb.active);
                }}
              />
              <div className="save-buttons">
                <button
                  type="button"
                  title={
                    wb.active.meta.localVersion
                      ? `Save local version (${shortcut("S")})`
                      : `Save (${shortcut("S")})`
                  }
                  className="rb-btn"
                  onClick={() => wb.save()}
                >
                  <Save size={15} />
                  Save
                </button>
                <IconButton
                  icon={ChevronDown}
                  label={`Save As… (${shortcut("S", true)})`}
                  onClick={() => wb.save(wb.active, true)}
                />
              </div>
            </>
          )
        )}
        <button
          type="button"
          className="rb-btn action-trigger"
          aria-label="Actions"
          title={`Actions (${shortcut("J")})`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => wb.launch()}
        >
          <Zap size={14} />
          Actions <kbd>{shortcut("J")}</kbd>
        </button>
        <button
          type="button"
          className="rb-btn activity-button"
          aria-label="Agent Activity"
          aria-description={`${wb.running} running, ${wb.reviewCount} to review`}
          aria-pressed={wb.activityOpen}
          onClick={wb.toggleActivity}
          title={`Agent Activity (${shortcut("J", true)})`}
        >
          {wb.running > 0 ? (
            <span className="spinner" aria-hidden="true" title={`${wb.running} running`} />
          ) : (
            <Activity size={15} />
          )}
          Agent Activity{wb.reviewCount > 0 && <span className="count">{wb.reviewCount}</span>}
        </button>
      </div>
    </header>
  );
}
function FileView({ doc }: { doc: Session }) {
  const Editor = doc.meta.engine === "duckdb" ? DatasetViewer : editors[doc.meta.kind];
  const active = doc === wb.active;
  return (
    <section
      className={`file-view ${active ? "current" : ""}`}
      aria-label={doc.meta.name}
      inert={!active}
    >
      {doc.meta.localVersion && (
        <div className="rb-row local-version">
          <History size={14} aria-hidden="true" />
          <span>
            Local version<span className="local-hint"> · Save keeps the original unchanged</span>
          </span>
          <div className="spacer" />
          <button type="button" className="link" onClick={() => wb.save(doc, true)}>
            Save a copy
          </button>
          <button
            type="button"
            className="link"
            disabled={doc.meta.conflict || !!doc.notice || !!doc.readError}
            onClick={() => wb.run(() => wb.replaceOriginal(doc))}
          >
            Replace original
          </button>
        </div>
      )}
      {(doc.meta.conflict || doc.notice || doc.readError) && (
        <div className="conflict">
          <AlertCircle size={15} />
          <span>
            {doc.notice ||
              doc.readError ||
              (doc.meta.localVersion
                ? "The original changed on disk. Your local version is still here."
                : "The original changed on disk. Your draft is still here.")}
          </span>
          <button className="rb-btn" type="button" onClick={() => wb.reload(doc)}>
            Reload
          </button>
          {!doc.meta.readOnly && (
            <button className="rb-btn" type="button" onClick={() => wb.save(doc, true)}>
              Save As…
            </button>
          )}
        </div>
      )}
      <Boundary reset={() => wb.reload(doc)} key={doc.generation}>
        <Suspense fallback={<Loader />}>
          <Editor
            doc={doc}
            active={active}
            save={() => wb.save(doc)}
            report={wb.report}
            inspect={wb.features.sql ? () => wb.launch("sql") : undefined}
            ask={() => wb.launch("ask")}
            calculation={wb.showCalculation}
            chart={wb.features.charts ? () => wb.launch("chart") : undefined}
            change={(ops) => wb.change(doc, ops)}
            ocrLanguages={wb.settings?.ocrLanguages}
            onOcrLanguages={(next) => wb.saveOcrLanguages(next)}
          />
        </Suspense>
      </Boundary>
    </section>
  );
}
function StatusBar() {
  const doc = wb.active;
  return (
    <footer className="status-bar">
      {wb.working > 0 ? <span className="spinner" /> : <HardDrive size={13} />}
      {doc ? (
        <>
          <span className="ellipsis" title={doc.path}>
            <bdi dir="ltr">{doc.path}</bdi>
          </span>
          <span className="status-item">
            {doc.meta.engine === "duckdb"
              ? "DuckDB · Read-only"
              : doc.meta.kind === "pdf"
                ? "Read-only"
                : doc.meta.conflict
                  ? "Disk conflict"
                  : doc.dirty
                    ? doc.written === doc.version
                      ? "Local draft"
                      : "Unsaved"
                    : doc.meta.localVersion
                      ? "Saved locally"
                      : "Saved"}
          </span>
        </>
      ) : (
        <span>Local workspace</span>
      )}
      <div className="spacer" />
      {wb.reviewCount > 0 && (
        <button type="button" onClick={() => wb.openActivity()}>
          <GitPullRequestArrow size={13} />
          {wb.reviewCount} to review
        </button>
      )}
      {doc && (
        <>
          <span className="ellipsis">{doc.selection.detail}</span>
          <span>{formatBytes(doc.meta.size)}</span>
          <span>{doc.meta.kind.toUpperCase()}</span>
        </>
      )}
    </footer>
  );
}
function App() {
  useSyncExternalStore(wb.subscribe, wb.snapshot);
  useEffect(() => {
    const connection = wb.connect().catch(wb.report);
    if (import.meta.env.MODE === "desktop_native_test") {
      void connection.then(async () => (await import("../tests/native")).checkNative(wb));
    }
    window.addEventListener("keydown", shortcuts, true);
    return () => {
      window.removeEventListener("keydown", shortcuts, true);
      void connection.then((stop) => stop?.());
    };
  }, []);
  const feed = useActivityFeed(wb);
  const decision = wb.question;
  return (
    <div className="workspace">
      <Header />
      <div className={`work-row ${wb.activityOpen ? "with-activity" : ""}`}>
        {wb.explorerVisible && <SideBar wb={wb} />}
        <main className="canvas">
          <AgentOffer wb={wb} />
          <div className="file-stage">
            {!wb.active &&
              (wb.projects.active ? (
                <Boundary key={wb.projects.active.id}>
                  <Suspense fallback={<Loader message="Opening project…" />}>
                    <ProjectPage hub={wb.projects} project={wb.projects.active} />
                  </Suspense>
                </Boundary>
              ) : wb.projects.page === "inbox" ? (
                <Inbox wb={wb} feed={feed} />
              ) : (
                <Home wb={wb} />
              ))}
            {wb.tabs.map((doc) => (
              <FileView key={doc.id} doc={doc} />
            ))}
          </div>
        </main>
        <aside
          className="agent-panel"
          aria-label="Agent Activity"
          hidden={!wb.activityOpen}
          style={{ width: wb.width }}
        >
          <Boundary>
            <Suspense fallback={<Loader message="Connecting to workspace…" />}>
              {wb.activityOpen && <AgentActivity wb={wb} feed={feed} />}
            </Suspense>
          </Boundary>
        </aside>
      </div>
      <StatusBar />
      {wb.fileTools.dialog && (
        <Boundary reset={wb.fileTools.close}>
          <FileDialogs wb={wb} />
        </Boundary>
      )}
      {(wb.projects.modal || wb.projects.evidence) && (
        <Boundary reset={wb.projects.close}>
          <Suspense fallback={null}>
            <Dialogs hub={wb.projects} />
          </Suspense>
        </Boundary>
      )}
      {wb.menu && (
        <Modal
          title="New file"
          close={() => {
            wb.menu = false;
            wb.notify();
          }}
          wide
        >
          <NewFile wb={wb} />
        </Modal>
      )}
      {wb.actions && (
        <Boundary reset={wb.dismissActions}>
          <Suspense fallback={null}>
            <Actions wb={wb} request={wb.actions} />
          </Suspense>
        </Boundary>
      )}
      {wb.chart && (
        <Boundary reset={() => wb.openChart()}>
          <Suspense fallback={null}>
            <Charts key={wb.chartSerial} wb={wb} request={wb.chart} />
          </Suspense>
        </Boundary>
      )}
      {wb.calculation && <Calculation wb={wb} request={wb.calculation} />}
      {wb.linkedReview && <Review item={wb.linkedReview} wb={wb} focused />}
      {wb.history && (
        <Boundary>
          <Suspense fallback={null}>
            <VersionHistory key={wb.history.id} wb={wb} doc={wb.history} />
          </Suspense>
        </Boundary>
      )}
      {wb.preferences && (
        <Boundary>
          <Suspense fallback={null}>
            <Preferences wb={wb} page={wb.preferences} />
          </Suspense>
        </Boundary>
      )}
      {decision && (
        <Modal title={decision.title} close={() => decision.complete("Cancel")}>
          <p>{decision.body}</p>
          <div className="modal-actions">
            {decision.choices.map((c, i) => (
              <button
                type="button"
                className={`rb-btn ${i === decision.choices.length - 1 ? "primary" : ""} ${c === "Discard" ? "danger" : ""}`}
                key={c}
                onClick={() => decision.complete(c)}
              >
                {c}
              </button>
            ))}
          </div>
        </Modal>
      )}
      {wb.notice && (
        <div role={wb.error ? "alert" : "status"} className={`toast ${wb.error ? "error" : ""}`}>
          {wb.error ? <AlertCircle size={16} /> : <Check size={16} />}
          <span>{wb.notice}</span>
          <IconButton
            icon={X}
            label="Dismiss"
            onClick={() => {
              wb.notice = "";
              wb.notify();
            }}
          />
        </div>
      )}
      <div className="drop-hint">Drop files or a folder to open</div>
    </div>
  );
}

const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <Boundary>
      <App />
    </Boundary>,
  );
