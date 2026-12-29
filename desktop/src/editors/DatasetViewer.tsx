import {
  ArrowDown,
  ArrowUp,
  ChartColumn,
  ChartNoAxesColumn,
  ChevronLeft,
  ChevronRight,
  Database,
  Filter,
  RotateCw,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { asError, type Row, rpc } from "../bridge";
import { cancelAnalysis, exportDataset } from "../datasets";
import type { EditorProps } from "../session";
import { IconButton } from "../ui";
import "./dataset.css";

type Stats = {
  column: string;
  type: string;
  nulls: number;
  approxDistinct: number;
  min: Row[number];
  max: Row[number];
  mean: number | null;
  sum: Row[number];
  numeric: boolean;
};
type Page = {
  total: number;
  matched: number;
  offset: number;
  pageSize: number;
  viewSql: string;
  firstColumn: number;
  schema: { columns: string[]; types: string[] };
  stats?: Stats;
  rows: { row: number; cells: Row }[];
};
type View = {
  search: string;
  sort?: string;
  descending?: boolean;
  stats?: string;
  offset: number;
  columnOffset: number;
};
const initial: View = { search: "", offset: 0, columnOffset: 0 };
const fmt = (v: Row[number]) =>
  v == null
    ? "—"
    : typeof v === "number"
      ? v.toLocaleString(undefined, { maximumFractionDigits: 6 })
      : String(v);

function Summary({
  stats,
  matched,
  close,
  inspect,
}: {
  stats: Stats;
  matched: number;
  close: () => void;
  inspect?: (sum?: string) => void;
}) {
  return (
    <section className="dataset-summary" aria-label="Column statistics">
      <strong title={stats.column}>{stats.column}</strong>
      <dl>
        {(
          [
            ["Rows", matched],
            ["Nulls", stats.nulls],
            ...(stats.numeric ? [["Sum", stats.sum]] : []),
            ["Est. distinct", stats.approxDistinct],
            ["Min", stats.min],
            ["Max", stats.max],
            ...(stats.mean == null ? [] : [["Mean", stats.mean]]),
          ] as [string, Row[number]][]
        ).map(([key, v]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd title={String(v ?? "")}>
              {key === "Sum" || key === "Rows" ? (
                <button
                  type="button"
                  disabled={!inspect}
                  className="calc-value"
                  title="Show calculation"
                  onClick={() => inspect?.(key === "Sum" ? stats.column : undefined)}
                >
                  {fmt(v)}
                </button>
              ) : (
                fmt(v)
              )}
            </dd>
          </div>
        ))}
      </dl>
      <IconButton label="Close statistics" icon={X} onClick={close} />
    </section>
  );
}

export default function DatasetViewer({ doc, inspect, chart, report, calculation }: EditorProps) {
  const { path, revision } = doc.meta;
  const [hit, highlight] = useState<{ row: number; column: number }>();
  const [view, setView] = useState<View>(initial);
  const [term, search] = useState("");
  const [page, show] = useState<Page>();
  const [error, fail] = useState("");
  const [message, inform] = useState("");
  const [loading, setLoading] = useState(true);
  const [exporting, saving] = useState(false);
  const grid = useRef<HTMLDivElement>(null);
  const task = useRef<string | undefined>(undefined);
  const controller = useRef<AbortController | null>(null);
  const busy = loading || exporting || view.search !== term;
  const ready = page && !busy && !error;
  const breakdown = (sum?: string) =>
    calculation({
      op: "datasetCalculation",
      title: sum ?? "Row count",
      params: { path, revision, search: view.search, sum },
    });
  useEffect(() => {
    if (hit && page && !loading)
      grid.current
        ?.querySelector(".dataset-hit")
        ?.scrollIntoView({ block: "center", inline: "center" });
  }, [hit, page, loading]);

  useEffect(() => {
    if (term === view.search) return;
    const timeout = setTimeout(
      () => setView((prev) => ({ ...prev, offset: 0, search: term })),
      term ? 300 : 0,
    );
    return () => clearTimeout(timeout);
  }, [term, view.search]);

  useEffect(() => {
    const analysisId = crypto.randomUUID();
    task.current = analysisId;
    setLoading(true);
    fail("");
    inform("");
    rpc<Page>("inspect", { path, revision, ...view, limit: 80, analysisId })
      .then((next) => {
        if (task.current !== analysisId) return;
        show(next);
        doc.datasetView = { search: view.search, sql: next.viewSql };
        if (grid.current) grid.current.scrollTop = 0;
      })
      .catch((e) => {
        if (task.current === analysisId) fail(asError(e));
      })
      .finally(() => {
        if (task.current === analysisId) {
          task.current = undefined;
          setLoading(false);
        }
      });
    return () => {
      if (task.current === analysisId) {
        task.current = undefined;
        void cancelAnalysis(analysisId).catch(() => {});
      }
    };
  }, [path, revision, view, doc]);

  useEffect(() => {
    doc.editor = {
      reveal: ({ part, column = 0 }) => {
        const start = doc.meta.kind === "parquet" ? 1 : 2;
        search("");
        setView({
          ...initial,
          offset: Math.max(0, Math.floor((part - start) / 80) * 80),
          columnOffset: Math.max(0, Math.floor(column / 256) * 256),
        });
        highlight({ row: part, column });
      },
      snapshot: async () => {
        throw Error("This dataset is read-only.");
      },
      exportDataset: async () => {
        if (!ready || !page) throw Error("Wait for a current dataset preview before exporting.");
        const signal = new AbortController();
        controller.current = signal;
        saving(true);
        inform("");
        try {
          const message = await exportDataset(
            [{ path, revision }],
            { search: view.search, sort: view.sort, descending: view.descending },
            `${path.replace(/\.[^.]+$/, "")} results.csv`,
            signal.signal,
          );
          if (message) inform(message);
        } finally {
          controller.current = null;
          saving(false);
        }
      },
    };
    return () => {
      doc.editor = null;
    };
  }, [doc, path, revision, ready, page, view.search, view.sort, view.descending]);
  useEffect(() => () => controller.current?.abort(), []);

  const cols = page?.schema.columns ?? [];
  const start = (page?.firstColumn ?? 1) - 1;
  const width = page?.rows[0]?.cells.length ?? Math.min(cols.length - start, 256);
  const end = (page?.offset ?? 0) + (page?.rows.length ?? 0);
  const change = (fields: Partial<View>) => setView((prev) => ({ ...prev, ...fields }));
  function sort(key: string) {
    change({
      sort: view.sort === key && view.descending ? undefined : key,
      descending: view.sort === key && !view.descending,
      offset: 0,
    });
  }
  function stop() {
    if (task.current) void cancelAnalysis(task.current).catch(report);
    controller.current?.abort();
  }
  function stats(key: string) {
    change({ stats: key === view.stats ? undefined : key });
  }
  return (
    <div className="dataset-view">
      <div className="rb-tools" role="toolbar" aria-label="Dataset tools">
        <label className="rb-search dataset-search">
          <Filter size={14} />
          <input
            aria-label="Filter dataset rows"
            placeholder="Filter all rows"
            value={term}
            onChange={(e) => search(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") search("");
            }}
          />
          {term && <IconButton label="Clear filter" icon={X} onClick={() => search("")} />}
        </label>
        {page && (
          <button
            type="button"
            disabled={!ready}
            title="Show calculation"
            className="dataset-count calc-value"
            onClick={() => breakdown()}
          >
            {fmt(page.matched)}
            {view.search ? ` of ${fmt(page.total)}` : ""} rows
          </button>
        )}
        <div className="spacer" />
        {busy && <span className="spinner" />}
        {(loading || exporting) && (
          <button className="rb-btn" type="button" onClick={stop}>
            Cancel {exporting ? "export" : ""}
          </button>
        )}
        {inspect && (
          <button
            type="button"
            className="rb-btn"
            onClick={inspect}
            disabled={!ready}
            title="Open the current view in the SQL editor"
          >
            <Database size={14} />
            SQL
          </button>
        )}
        {chart && (
          <button
            type="button"
            className="rb-btn"
            onClick={chart}
            disabled={!ready || !page?.matched}
            title="Chart all matching rows"
          >
            <ChartColumn size={15} />
            Create chart
          </button>
        )}
      </div>
      {message && (
        <div className="dataset-notice" role="status">
          <span className="ellipsis">{message}</span>
          <IconButton label="Dismiss export message" icon={X} onClick={() => inform("")} />
        </div>
      )}
      {error && (
        <div className="dataset-notice error" role="alert">
          <span>{error}</span>
          <button type="button" className="rb-btn" onClick={() => setView({ ...view })}>
            <RotateCw size={14} />
            Retry
          </button>
          {(view.search || view.sort || view.stats) && (
            <button
              type="button"
              className="rb-btn"
              onClick={() => {
                search("");
                setView(initial);
              }}
            >
              Reset
            </button>
          )}
        </div>
      )}
      {page?.stats && (
        <Summary
          inspect={ready ? breakdown : undefined}
          stats={page.stats}
          matched={page.matched}
          close={() => change({ stats: undefined })}
        />
      )}
      {!page && loading && (
        <div className="dataset-empty" role="status">
          Reading columns and rows…
        </div>
      )}
      {page && (
        <>
          <div className="dataset-grid" ref={grid} aria-busy={loading}>
            <table aria-label="Dataset rows">
              <thead>
                <tr>
                  <th scope="col" className="dataset-row-id">
                    Row
                  </th>
                  {cols.slice(start, start + width).map((name, i) => {
                    const selected = view.sort === name;
                    const Sort = view.descending ? ArrowDown : ArrowUp;
                    return (
                      <th
                        scope="col"
                        key={start + i}
                        aria-sort={
                          selected ? (view.descending ? "descending" : "ascending") : "none"
                        }
                      >
                        <div className="dataset-column">
                          <button
                            type="button"
                            className="dataset-sort"
                            aria-label={`Sort by ${name}`}
                            title={`Sort by ${name}`}
                            onClick={() => sort(name)}
                          >
                            <span className="ellipsis">{name}</span>
                            {selected && <Sort size={14} />}
                            <small>{page.schema.types[start + i]}</small>
                          </button>
                          <IconButton
                            icon={ChartNoAxesColumn}
                            label={`Statistics for ${name}`}
                            pressed={view.stats === name}
                            onClick={() => stats(name)}
                          />
                        </div>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {page.rows.map(({ row, cells }) => (
                  <tr key={row}>
                    <th className="dataset-row-id" scope="row">
                      {row.toLocaleString()}
                    </th>
                    {cells.map((v, i) => {
                      const numeric =
                        typeof v === "number" ||
                        !!page.schema.types[start + i]?.startsWith("DECIMAL");
                      const isHit = hit?.row === row && hit.column === start + i;
                      return (
                        <td
                          key={start + i}
                          className={[isHit ? "dataset-hit" : "", numeric ? "number" : ""]
                            .filter(Boolean)
                            .join(" ")}
                          title={String(v ?? "NULL")}
                        >
                          {v == null ? <em>NULL</em> : String(v)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            {!page.rows.length && !busy && (
              <div className="dataset-empty">
                {view.search
                  ? "No matching rows. Try another filter."
                  : "This dataset has no rows."}
              </div>
            )}
          </div>
          <nav className="dataset-footer" aria-label="Dataset pages">
            {cols.length > width ? (
              <>
                <IconButton
                  icon={ChevronLeft}
                  label="Previous columns"
                  disabled={busy || start === 0}
                  onClick={() => change({ columnOffset: Math.max(0, start - 256) })}
                />
                <span>
                  Columns {fmt(start + 1)}–{fmt(start + width)} of {fmt(cols.length)}
                </span>
                <IconButton
                  icon={ChevronRight}
                  label="Next columns"
                  disabled={busy || start + width >= cols.length}
                  onClick={() => change({ columnOffset: start + width })}
                />
              </>
            ) : (
              <span>
                {fmt(cols.length)} {cols.length === 1 ? "column" : "columns"}
              </span>
            )}
            <div className="spacer" />
            <span aria-live="polite">
              {fmt(page.rows.length ? page.offset + 1 : 0)}–{fmt(end)} of {fmt(page.matched)}
            </span>
            <IconButton
              icon={ChevronLeft}
              label="Previous rows"
              disabled={busy || !page.offset}
              onClick={() => change({ offset: Math.max(0, page.offset - page.pageSize) })}
            />
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const n = Number(new FormData(e.currentTarget).get("page"));
                if (n >= 1) change({ offset: (n - 1) * page.pageSize });
              }}
            >
              <input
                key={page.offset}
                aria-label="Go to page"
                name="page"
                type="number"
                min={1}
                max={Math.max(1, Math.ceil(page.matched / page.pageSize))}
                defaultValue={Math.floor(page.offset / page.pageSize) + 1}
                disabled={busy || page.matched <= page.pageSize}
              />
            </form>
            <IconButton
              icon={ChevronRight}
              label="Next rows"
              disabled={busy || end >= page.matched}
              onClick={() => change({ offset: end })}
            />
          </nav>
        </>
      )}
    </div>
  );
}
