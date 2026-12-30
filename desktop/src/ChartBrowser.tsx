import {
  ChartBar,
  ChartColumn,
  ChartLine,
  ChartPie,
  Check,
  Copy,
  Link2,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { asError, copyText } from "./bridge";
import { ChartStudio } from "./ChartStudio";
import { type ChartRequest, type ChartSummary, chart } from "./charts";
import { IconButton, Loader, Modal } from "./ui";
import type { Workbench } from "./workbench";
import "./charts.css";

const icons = { bar: ChartBar, line: ChartLine, column: ChartColumn, pie: ChartPie };
function ChartLibrary({ wb }: { wb: Workbench }) {
  const [rows, set] = useState<ChartSummary[]>();
  const [filter, search] = useState("");
  const [error, fail] = useState("");
  const [editing, edit] = useState("");
  const [copied, confirmCopy] = useState("");
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => confirmCopy(""), 2500);
    return () => clearTimeout(timer);
  }, [copied]);
  const [title, name] = useState("");
  const [busy, wait] = useState(false);
  const refresh = useCallback(async () => set(await chart<ChartSummary[]>("list")), []);
  useEffect(() => {
    void refresh().catch((e) => fail(asError(e)));
  }, [refresh]);
  const file = wb.active?.meta;
  const project = wb.projects.active;
  const available =
    file?.kind === "csv" || file?.kind === "xlsx" || file?.kind === "parquet" || project;
  const matching = rows?.filter((v) =>
    `${v.title} ${v.sourceName}`.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()),
  );
  async function act(
    item: ChartSummary,
    action: "link" | "delete" | "duplicate" | "rename" | "dismiss",
  ) {
    if (busy) return;
    wait(true);
    fail("");
    try {
      confirmCopy("");
      if (action === "link" && item.appLink) {
        await copyText(item.appLink);
        confirmCopy(item.id);
        return;
      }
      const remove = action === "dismiss" ? "Dismiss" : "Delete";
      if (
        (action === "delete" || action === "dismiss") &&
        (await wb.decide(
          `${remove} chart?`,
          "“" +
            item.title +
            "” will be removed from this workspace. Its links will stop working. Source files stay unchanged.",
          ["Cancel", remove],
        )) !== remove
      )
        return;
      await chart(action, { id: item.id, version: item.version, title: title.trim() });
      edit("");
      await Promise.all([refresh(), wb.inbox()]);
    } catch (e) {
      fail(asError(e));
    } finally {
      wait(false);
    }
  }
  function create() {
    wb.openChart();
    if (available) wb.launch("chart");
    else void wb.openFiles();
  }
  return (
    <Modal
      title="Chart library"
      wide
      close={() => {
        if (!busy) wb.openChart();
      }}
    >
      <div className="chart-library">
        <div className="rb-row">
          <label className="rb-search">
            <Search size={15} />
            <input
              aria-label="Search charts"
              placeholder="Search charts and sources"
              type="search"
              value={filter}
              onChange={(e) => search(e.target.value)}
            />
          </label>
          <button type="button" className="rb-btn primary" onClick={create}>
            <Plus size={15} />
            {available ? "Create chart" : "Open a table"}
          </button>
        </div>
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        {!rows && !error ? (
          <Loader message="Loading charts…" />
        ) : matching?.length ? (
          <div className="chart-list">
            {matching.map((item) => {
              const Icon = icons[item.type];
              const draft = item.status === "draft";
              return (
                <div className="library-row rb-row" key={item.id}>
                  <span className={`chart-symbol ${item.type}`}>
                    <Icon size={20} />
                  </span>
                  {editing === item.id ? (
                    <form
                      className="rb-row"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void act(item, "rename");
                      }}
                    >
                      <input
                        aria-label="Chart name"
                        maxLength={256}
                        value={title}
                        onChange={(e) => name(e.target.value)}
                      />
                      <IconButton
                        label="Confirm rename"
                        icon={Check}
                        disabled={busy || !title.trim()}
                        onClick={() => void act(item, "rename")}
                      />
                      <IconButton label="Cancel rename" icon={X} onClick={() => edit("")} />
                    </form>
                  ) : (
                    <>
                      <button
                        type="button"
                        aria-label={(draft ? "Review chart " : "Open ") + item.title}
                        className="open-plot"
                        onClick={() => wb.openChart({ id: item.id })}
                      >
                        <strong className="ellipsis">{item.title}</strong>
                        <small className="ellipsis">
                          {item.sourceName} ·{" "}
                          {new Date(item.updated).toLocaleDateString(undefined, {
                            month: "short",
                            day: "numeric",
                            year: "numeric",
                          })}{" "}
                          · Version {item.version}
                        </small>
                      </button>
                      {item.appLink && (
                        <IconButton
                          label={copied === item.id ? "Chart link copied" : "Copy chart link"}
                          icon={copied === item.id ? Check : Link2}
                          disabled={busy}
                          onClick={() => void act(item, "link")}
                        />
                      )}
                      {draft ? (
                        <span className="chart-tag">For review</span>
                      ) : (
                        <>
                          <IconButton
                            label="Rename chart"
                            icon={Pencil}
                            disabled={busy}
                            onClick={() => {
                              edit(item.id);
                              name(item.title);
                            }}
                          />
                          <IconButton
                            label="Duplicate chart"
                            icon={Copy}
                            disabled={busy}
                            onClick={() => void act(item, "duplicate")}
                          />
                        </>
                      )}
                      <IconButton
                        label={draft ? "Dismiss chart" : "Delete chart"}
                        icon={Trash2}
                        disabled={busy}
                        onClick={() => void act(item, draft ? "dismiss" : "delete")}
                      />
                    </>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          !error && (
            <div className="project-empty">
              <ChartColumn size={27} />
              <h3>{filter ? "No matching charts" : "Save your first chart"}</h3>
              <p>
                {filter
                  ? "Try a different title or source."
                  : "Choose Create chart in Actions on a table or project, or plot a SQL result."}
              </p>
            </div>
          )
        )}
        <p className="muted">
          Charts stay on this computer. Each keeps its last saved result until you refresh it.
        </p>
      </div>
    </Modal>
  );
}
export default function Charts({ wb, request }: { wb: Workbench; request: ChartRequest }) {
  return "library" in request ? (
    <ChartLibrary wb={wb} />
  ) : (
    <ChartStudio wb={wb} request={request} />
  );
}
