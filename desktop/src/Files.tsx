import {
  ArrowUp,
  ChevronDown,
  Clock3,
  Ellipsis,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderPlus,
  History,
  Inbox,
  Library,
  Plug,
  Plus,
  ReceiptText,
  Search,
  Settings2,
  X,
} from "lucide-react";
import { useState } from "react";
import { AgentSetup } from "./AgentSetup";
import { basename, type FileItem } from "./bridge";
import { Welcome } from "./Connections";
import { FileRow, ItemIcon } from "./files/Manage";
import { parentFolder, shortcut } from "./platform";
import { ProjectHome, ProjectNavigation } from "./projects/Navigation";
import { FileIcon, IconButton, kinds, names } from "./ui";
import { WorkspaceSetup } from "./WorkspaceSetup";
import type { Workbench } from "./workbench";

export function SideBar({ wb }: { wb: Workbench }) {
  const [search, setSearch] = useState("");
  const [filesShown, files] = useState(true);
  const [recentShown, recent] = useState(true);
  const entry = (item: FileItem) => {
    const { path, folder } = item;
    const name = basename(path);
    if (!name.toLowerCase().includes(search.toLowerCase())) return null;
    const active = wb.active?.path === path;
    const tab = wb.tabs.find((t) => t.path === path);
    return (
      <div key={path} className="sidebar-file">
        <button
          type="button"
          className={`explorer-line ${active ? "selected" : ""}`}
          aria-current={active ? "page" : undefined}
          title={path}
          onClick={() =>
            folder
              ? wb.run(() => wb.folder(path))
              : item.supported === false
                ? wb.fileTools.manage(item)
                : wb.open([path])
          }
        >
          <ItemIcon item={item} />
          <span className="ellipsis">{name}</span>
          {(tab?.dirty ?? item.dirty) ? (
            <span className="dirty" title="Unsaved draft" />
          ) : (tab ? tab.meta.localVersion : item.localVersion) ? (
            <History className="local-history" size={13} aria-label="Local version" />
          ) : null}
        </button>
        {!folder && (
          <IconButton
            icon={Ellipsis}
            label={`Actions for ${name}`}
            onClick={() => wb.fileTools.manage(item)}
          />
        )}
      </div>
    );
  };
  return (
    <aside className="explorer" aria-label="File explorer">
      <div className="explorer-scroll">
        <ProjectNavigation wb={wb} />
        <div className="rb-row actions">
          <button type="button" className="rb-btn" onClick={wb.openFiles}>
            <FolderOpen size={15} />
            Open file
          </button>
          <IconButton
            icon={Plus}
            label={`New file (${shortcut("N")})`}
            onClick={() => {
              wb.menu = true;
              wb.notify();
            }}
          />
        </div>
        <label className="rb-search">
          <Search size={15} />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter files"
            aria-label="Filter files"
          />
        </label>
        {wb.directory ? (
          <section>
            <div className="rb-row side-heading">
              <button
                type="button"
                title={wb.directory}
                className="fold"
                aria-expanded={filesShown}
                onClick={() => files(!filesShown)}
              >
                <ChevronDown size={13} />
                <span className="ellipsis">{basename(wb.directory)}</span>
              </button>
              <IconButton
                icon={ArrowUp}
                label="Parent folder"
                onClick={() => wb.run(() => wb.folder(parentFolder(wb.directory)))}
              />
              <IconButton
                icon={FolderPlus}
                label="Create folder here"
                onClick={() => wb.fileTools.show({ type: "mkdir", folder: wb.directory })}
              />
              <IconButton icon={X} label="Close folder" onClick={wb.clearFolder} />
            </div>
            {filesShown && (wb.files.length ? wb.files.map(entry) : <p>Empty folder</p>)}
          </section>
        ) : (
          <button type="button" className="explorer-line" onClick={() => wb.run(() => wb.folder())}>
            <Folder size={16} />
            Open folder
          </button>
        )}
        <section>
          <div className="rb-row side-heading">
            <button
              type="button"
              className="fold"
              aria-expanded={recentShown}
              onClick={() => recent(!recentShown)}
            >
              <ChevronDown size={13} />
              Recent
            </button>
          </div>
          {recentShown &&
            (wb.recent.length ? wb.recent.map(entry) : <p>Files you open will appear here.</p>)}
        </section>
      </div>
      <footer>
        <button
          type="button"
          className="explorer-line"
          aria-label="MCP access"
          onClick={() => wb.configure("access")}
        >
          <Plug size={16} />
          MCP access
        </button>
        <button type="button" className="explorer-line" onClick={() => wb.configure("providers")}>
          <Settings2 size={16} />
          Settings<kbd>{shortcut(",")}</kbd>
        </button>
      </footer>
    </aside>
  );
}

export function NewFile({ wb }: { wb: Workbench }) {
  const visible = kinds.filter((k) => wb.features.spreadsheets || (k !== "xlsx" && k !== "csv"));
  return (
    <div className="new-types">
      {visible.map((kind) => (
        <button type="button" key={kind} onClick={() => wb.create(kind)}>
          <span className={`type-art ${kind}`}>
            <FileIcon kind={kind} size={26} />
          </span>
          <strong>{names[kind]}</strong>
          <small>.{kind}</small>
        </button>
      ))}
    </div>
  );
}

export function Home({ wb }: { wb: Workbench }) {
  if (wb.initializing) return null;
  if (wb.setupStep === "agents")
    return (
      <div className="home" key="agents">
        <AgentSetup
          wb={wb}
          back={() => {
            wb.setupStep = "workspace";
            wb.notify();
          }}
          close={() => {
            wb.setupStep = undefined;
            wb.notify();
          }}
        />
      </div>
    );
  if (wb.setupStep === "workspace")
    return (
      <div className="home">
        <WorkspaceSetup wb={wb} onboarding />
      </div>
    );
  return <Landing wb={wb} key={wb.workspace.format} />;
}
function Landing({ wb }: { wb: Workbench }) {
  const [query, find] = useState("");
  const { format } = wb.workspace;
  const invoiceHome = format === "invoices" && wb.features.invoices;
  const description = {
    documents: "Organize folders and search your documents on this computer.",
    invoices: invoiceHome
      ? "Collect invoices and check each total against its source."
      : "Your financial documents and projects on this computer.",
    analysis: "Open a spreadsheet, CSV or Parquet dataset to explore the data.",
    coordination: "Keep project documents, notes and reviews together.",
    general: "Your projects, documents and data on this computer.",
  };
  return (
    <div className="home">
      <div className="start file-landing">
        <div className="welcome-row">
          <div>
            <h1>Files</h1>
            <p className="muted">{description[format]}</p>
          </div>
          <div className="rb-row home-actions">
            <button type="button" className="rb-btn" onClick={() => wb.run(() => wb.folder())}>
              <Folder size={16} />
              Open folder
            </button>
            {wb.features.charts && wb.hasSavedCharts && (
              <button
                type="button"
                className="rb-btn"
                onClick={() => wb.openChart({ library: true })}
              >
                <Library size={16} /> Chart library
              </button>
            )}
            {invoiceHome ? (
              <button
                type="button"
                className="rb-btn primary"
                onClick={() => wb.projects.open({ type: "create", starter: "invoices" })}
              >
                <ReceiptText size={16} /> New invoice register
              </button>
            ) : format === "documents" ? (
              <button
                type="button"
                className="rb-btn primary"
                onClick={() => wb.projects.open({ type: "search" })}
              >
                <Search size={16} /> Search documents<kbd>{shortcut("K")}</kbd>
              </button>
            ) : format === "coordination" ? (
              <button
                type="button"
                className="rb-btn primary"
                onClick={() => wb.projects.open({ type: "create" })}
              >
                <Plus size={16} /> New project
              </button>
            ) : (
              <button type="button" className="rb-btn primary" onClick={wb.openFiles}>
                <FolderOpen size={16} />
                {format === "analysis" ? "Open a table" : "Open file"}
                <kbd>{shortcut("O")}</kbd>
              </button>
            )}
          </div>
        </div>
        <button
          type="button"
          className="file-search"
          onClick={() => wb.projects.open({ type: "search" })}
        >
          <Search size={17} />
          <span>Search projects and documents</span>
          <kbd>{shortcut("K")}</kbd>
        </button>
        {wb.projects.count + wb.reviewCount > 0 && (
          <button type="button" className="file-reviews" onClick={wb.projects.inbox}>
            <Inbox size={16} />
            {wb.projects.count + wb.reviewCount} awaiting review
            <span className="spacer" />
            Open inbox
          </button>
        )}
        {wb.directory && (
          <section className="folder-contents">
            <div className="file-toolbar">
              <IconButton
                label="Up one folder"
                icon={ArrowUp}
                onClick={() => wb.run(() => wb.folder(parentFolder(wb.directory)))}
              />
              <h2 className="ellipsis" title={wb.directory}>
                <Folder size={16} />
                <span className="ellipsis">{basename(wb.directory)}</span>
              </h2>
              <span className="spacer" />
              <input
                type="search"
                placeholder="Filter by name"
                aria-label="Filter folder"
                value={query}
                onChange={(e) => find(e.target.value)}
              />
              <button
                className="rb-btn"
                type="button"
                onClick={() => wb.fileTools.show({ type: "mkdir", folder: wb.directory })}
              >
                <FolderPlus size={15} />
                New folder
              </button>
              <IconButton icon={X} label="Close folder view" onClick={wb.clearFolder} />
            </div>
            <p dir="ltr" className="muted ellipsis" title={wb.directory}>
              {wb.directory}
            </p>
            <div className="folder-list">
              {wb.files
                .filter((item) => basename(item.path).toLowerCase().includes(query.toLowerCase()))
                .map((item) => (
                  <FileRow
                    key={item.path}
                    wb={wb}
                    item={item}
                    openFolder={(path) => {
                      find("");
                      void wb.run(() => wb.folder(path));
                    }}
                  />
                ))}
              {!wb.files.length && <p className="empty-directory">This folder is empty.</p>}
              {!!wb.files.length &&
                query &&
                !wb.files.some((item) =>
                  basename(item.path).toLowerCase().includes(query.toLowerCase()),
                ) && <p className="empty-directory">No matching files.</p>}
            </div>
          </section>
        )}
        {wb.recent.length > 0 && (
          <section>
            <h2>
              <Clock3 size={16} />
              Recently opened
            </h2>
            {wb.recent.slice(0, 6).map((item) => (
              <FileRow key={item.path} item={item} wb={wb} detail={parentFolder(item.path)} />
            ))}
          </section>
        )}
        <ProjectHome wb={wb} />
        <h2>
          <FilePlus2 size={16} />
          Create new
        </h2>
        <NewFile wb={wb} />
        <Welcome wb={wb} />
      </div>
    </div>
  );
}
