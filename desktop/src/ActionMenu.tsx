import {
  AlignLeft,
  ArrowLeftRight,
  ChartColumn,
  ChevronRight,
  Columns3,
  Database,
  FileInput,
  FileSearch,
  FileText,
  FolderOpen,
  Library,
  Link2,
  ListFilter,
  type LucideIcon,
  MessagesSquare,
  PenLine,
  Plug,
  ScanText,
  Wrench,
} from "lucide-react";
import { useEffect, useRef } from "react";
import type { ActionRequest, CapturedFile, Intent } from "./actionScope";
import { copyScope } from "./deepLinks";
import { FileIcon } from "./ui";
import type { Workbench } from "./workbench";

type Choice = { id: Intent; title: string; description: string; icon: LucideIcon; prompt: string };
type Shortcut = { title: string; description?: string; icon: LucideIcon; act: () => void };

export function choices({ project, files }: ActionRequest): Choice[] {
  const kind = files[0]?.doc.meta.kind;
  const table = kind === "csv" || kind === "xlsx";
  const actions: Record<Intent, Omit<Choice, "id">> = {
    ask: {
      title: "Ask",
      description: "Get an answer with evidence",
      icon: MessagesSquare,
      prompt: "",
    },
    summarize: {
      title: "Summarize",
      description: "Find key points and open questions",
      icon: AlignLeft,
      prompt: "Summarize the main points and cite the source.",
    },
    transform: {
      title: "Transform",
      description: table ? "Propose changes to the data" : "Propose a rewrite or edit",
      icon: PenLine,
      prompt: "",
    },
    extract: {
      title: project ? "Extract fields" : "Extract",
      description: project ? "Preview fields from documents" : "Pull facts into a structured table",
      icon: FileInput,
      prompt: "",
    },
    compare: {
      title: "Compare",
      description: "Check differences across open files",
      icon: ArrowLeftRight,
      prompt: "Compare the selected files. Highlight differences and cite each source.",
    },
    sql: {
      title: "SQL editor",
      description: "Query locally without a provider",
      icon: Database,
      prompt: "",
    },
    enrich: {
      title: project ? "Enrich records" : "Enrich table",
      description: "Preview new columns for review",
      icon: Columns3,
      prompt: "",
    },
    chart: {
      title: "Create chart",
      description: project ? "Plot records from this view" : "Build a chart from the current table",
      icon: ChartColumn,
      prompt: "Compare the main values and choose clear axis labels.",
    },
    ocr: {
      title: "OCR",
      description: "Recognize scanned pages on this computer",
      icon: ScanText,
      prompt: "",
    },
    summary: {
      title: "Generate summary",
      description: "Draft an overview with citations",
      icon: FileText,
      prompt:
        "Summarize the main findings and cite the source documents. Propose the summary as an overview block.",
    },
    view: {
      title: "Create view",
      description: "Propose a saved register view",
      icon: ListFilter,
      prompt: "",
    },
  };
  const ids: Intent[] = project
    ? ["ask", "extract", "enrich", "summary", "view", "chart", "sql"]
    : files[0]?.doc.meta.engine === "duckdb"
      ? ["ask", "sql", "compare", "chart"]
      : table
        ? ["ask", "sql", "enrich", "transform", "compare", "chart"]
        : kind === "pdf"
          ? ["ask", "summarize", "extract", "ocr", "compare", "sql"]
          : kind
            ? ["ask", "summarize", "transform", "extract", "compare", "sql"]
            : [];
  return ids.map((id) => ({ id, ...actions[id] }));
}

function fileScope(file: CapturedFile, useSelection: boolean) {
  const { doc, area } = file;
  const range = area.text
    ? `${Array.from(area.text).length.toLocaleString()} characters`
    : area.range && doc.meta.kind === "pdf"
      ? `Page${area.range.includes(":") ? "s" : ""} ${area.range}`
      : area.range;
  return [area.sheet, useSelection && range ? range : area.sheet ? "Entire sheet" : "Entire file"]
    .filter(Boolean)
    .join(" · ");
}

function ProjectLabel({ request }: { request: ActionRequest }) {
  const { project, view } = request;
  return (
    <div className="rb-row scope-line">
      <FolderOpen size={16} />
      <strong className="ellipsis">{project?.name}</strong>
      <span className="ellipsis">
        {view ? project?.layout.views.find((v) => v.id === view)?.name : "All records"}
      </span>
    </div>
  );
}

export function Menu({
  wb,
  request,
  items,
  pick,
}: {
  wb: Workbench;
  request: ActionRequest;
  items: Choice[];
  pick: (intent: Intent) => void;
}) {
  const file = request.files[0];
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const id = requestAnimationFrame(() => list.current?.querySelector("button")?.focus());
    return () => cancelAnimationFrame(id);
  }, []);
  const shortcuts: Shortcut[] = items.length
    ? []
    : [
        { title: "Open file", icon: FileSearch, act: wb.openFiles },
        { title: "Connect MCP client", icon: Plug, act: () => wb.configure("access") },
        { title: "Run a tool", icon: Wrench, act: wb.openTools },
      ];
  const home = !file && !request.project && wb.projects.page === "home";
  if (
    wb.features.charts &&
    (wb.hasSavedCharts || wb.drafts.length > 0) &&
    (home || items.some(({ id }) => id === "chart"))
  ) {
    shortcuts.push({
      title: "Chart library",
      description: home ? undefined : "Browse saved charts and agent drafts",
      icon: Library,
      act: () => wb.openChart({ library: true }),
    });
  }
  return (
    <>
      {request.project ? (
        <ProjectLabel request={request} />
      ) : file ? (
        <div className="rb-row scope-line">
          <FileIcon kind={file.doc.meta.kind} />
          <strong className="ellipsis">{file.doc.meta.name}</strong>
          <span className="ellipsis">{fileScope(file, file.useSelection)}</span>
        </div>
      ) : (
        <p>Open a file or project to work with its content.</p>
      )}
      <div
        className="action-menu"
        role="toolbar"
        aria-orientation="vertical"
        aria-label="Available actions"
        ref={list}
        onKeyDown={(e) => {
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
          e.preventDefault();
          const all = Array.from(e.currentTarget.querySelectorAll("button"));
          const i = all.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            e.key === "Home"
              ? 0
              : e.key === "End"
                ? all.length - 1
                : (i + (e.key === "ArrowUp" ? -1 : 1) + all.length) % all.length;
          all[next]?.focus();
        }}
      >
        {[...items, ...shortcuts].map((item) => (
          <button
            type="button"
            key={item.title}
            aria-label={item.title}
            onClick={() => {
              if ("id" in item) return pick(item.id);
              wb.dismissActions();
              item.act();
            }}
          >
            <item.icon size={17} />
            <span>
              {item.description ? <strong>{item.title}</strong> : item.title}
              {item.description && <small>{item.description}</small>}
            </span>
            <ChevronRight size={15} />
          </button>
        ))}
        {(file || request.project) && (
          <div className="scope-links rb-row">
            <button type="button" onClick={() => void wb.run(() => copyScope(wb, request, false))}>
              <Link2 size={15} />
              Copy {request.project ? "project" : "file"} link
            </button>
            {(request.register || request.view || file?.area.range || file?.area.text) && (
              <button type="button" onClick={() => void wb.run(() => copyScope(wb, request, true))}>
                Copy link to{" "}
                {request.project ? "view" : file.doc.meta.kind === "pdf" ? "page" : "selection"}
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}

export interface FileChoice {
  file: CapturedFile;
  selected: boolean;
  include: boolean;
}
export function Sources({
  request,
  rows,
  change,
  multiple,
  compare,
  more,
  sql,
}: {
  request: ActionRequest;
  rows: FileChoice[];
  change: (rows: FileChoice[]) => void;
  multiple: boolean;
  compare: boolean;
  more: () => void;
  sql: boolean;
}) {
  if (request.project) return <ProjectLabel request={request} />;
  const included = rows.filter((r) => r.include);
  const first = rows[0];
  const scope = (row: FileChoice) => {
    const { area } = row.file;
    return area.text || area.range ? (
      <button
        type="button"
        className="pick-range"
        aria-pressed={row.selected}
        title={row.selected ? "Use the entire file or sheet" : "Use only this selection"}
        onClick={() => change(rows.map((r) => (r === row ? { ...r, selected: !r.selected } : r)))}
      >
        {row.selected ? fileScope(row.file, true) : `Use ${fileScope(row.file, true)}`}
      </button>
    ) : null;
  };
  const picker = (
    <div className="attached">
      {rows.map((row, i) => {
        const { doc, area } = row.file;
        return (
          <div key={doc.id} className="rb-row">
            <label className="rb-row">
              <input
                type="checkbox"
                disabled={i === 0}
                checked={row.include}
                onChange={() =>
                  change(rows.map((r) => (r === row ? { ...r, include: !r.include } : r)))
                }
              />
              <FileIcon kind={doc.meta.kind} />
              <span className="ellipsis" title={doc.path}>
                {doc.meta.name}
                {area.sheet ? ` · ${area.sheet}` : ""}
              </span>
            </label>
            {row.include && i > 0 && scope(row)}
            {sql && row.include && (
              <code>data{included.indexOf(row) > 0 ? included.indexOf(row) + 1 : ""}</code>
            )}
          </div>
        );
      })}
      <button type="button" className="link" onClick={more}>
        Open more files…
      </button>
    </div>
  );
  return (
    <div className="source-picker">
      <div className="rb-row scope-line">
        <FileIcon kind={first.file.doc.meta.kind} />
        <strong className="ellipsis" title={first.file.doc.path}>
          {first.file.doc.meta.name}
          {!first.selected && first.file.area.sheet ? ` · ${first.file.area.sheet}` : ""}
        </strong>
        {scope(first)}
        {!first.selected && <span>{first.file.area.sheet ? "Entire sheet" : "Entire file"}</span>}
      </div>
      {multiple && (
        <details open={compare || included.length > 1}>
          <summary className="source-label">
            {included.length > 1 ? `${included.length} files included` : "Include other files"}
          </summary>
          {picker}
        </details>
      )}
      {compare && included.length < 2 && (
        <p className="muted">Choose at least two files to compare.</p>
      )}
    </div>
  );
}
