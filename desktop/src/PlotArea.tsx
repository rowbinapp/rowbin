import {
  ArrowUpRight,
  ChartColumn,
  Database,
  FileSpreadsheet,
  Sparkles,
  Table2,
} from "lucide-react";
import { useState } from "react";
import { basename } from "./bridge";
import type { ChartPreview, ChartSource } from "./charts";
import { DataTable } from "./Results";
import { Loader } from "./ui";

export const plotUrl = (v: ChartPreview) => `data:image/svg+xml;base64,${v.svg}`;
export function PlotArea({
  plot,
  source,
  loading,
  blocked,
  error,
  agent,
  visit,
  inspect,
}: {
  inspect?: (row: number, series: number) => void;
  plot?: ChartPreview;
  source?: ChartSource;
  loading: boolean;
  blocked: boolean;
  error: string;
  agent?: () => void;
  visit: (source: ChartSource) => void;
}) {
  const [table, show] = useState(false);
  const s = source ?? plot?.source;
  const title = [
    s?.name || (s?.path && basename(s.path)) || (s?.sql ? "SQL result" : "Source"),
    s?.sheet,
    s?.range,
    s?.viewName,
    s?.registerOptions?.kind?.toUpperCase(),
    s?.registerOptions?.filter && `Filter “${s.registerOptions.filter}”`,
    s?.proposalId ? "Proposed columns" : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="plot-area">
      <div className="plot-tools rb-row">
        <div className="segmented">
          <button type="button" aria-pressed={!table} onClick={() => show(false)}>
            <ChartColumn size={14} />
            Chart
          </button>
          <button type="button" aria-pressed={table} onClick={() => show(true)}>
            <Table2 size={14} />
            Data
          </button>
        </div>
        <div className="spacer" />
        {inspect && (
          <button
            type="button"
            className="rb-btn"
            disabled={loading || blocked || !!error}
            onClick={() => inspect(0, 0)}
          >
            Show calculation
          </button>
        )}
        {agent && (
          <button
            type="button"
            className="rb-btn"
            disabled={blocked || loading || !!error || !plot}
            onClick={agent}
          >
            <Sparkles size={14} />
            Ask agent
          </button>
        )}
      </div>
      <div className={`plot-surface${table ? " plot-table" : ""}`} aria-busy={loading}>
        {error ? (
          <p role="alert" className="form-error">
            {error}
          </p>
        ) : !plot ? (
          <Loader message="Reading source data…" />
        ) : table ? (
          <DataTable
            inspect={blocked || loading ? undefined : inspect}
            columns={[plot.spec.x, ...plot.data.series.map((v) => v.name)]}
            rows={plot.data.labels.map((label, i) => [
              label,
              ...plot.data.series.map((s) => s.values[i]),
            ])}
          />
        ) : (
          <>
            <img src={plotUrl(plot)} alt={plot.spec.title} />
            {inspect && !blocked && !loading && !!plot.targets?.paths.length && (
              // biome-ignore lint/a11y/useSemanticElements: The interactive shapes share the image's SVG coordinate system.
              <svg
                className="plot-targets"
                viewBox={`0 0 960 ${plot.targets.height}`}
                aria-label="Inspect chart values"
                role="group"
              >
                <title>Show calculation</title>
                {plot.targets.paths.map(([i, j, d]) => {
                  const series = plot.data.series[j];
                  const label = [
                    plot.data.labels[i],
                    series.name,
                    series.values[i]?.toLocaleString(),
                  ].join(" · ");
                  return (
                    // biome-ignore lint/a11y/useSemanticElements: HTML buttons cannot follow a pie sector or SVG point.
                    <path
                      key={`${i}-${j}`}
                      d={d}
                      tabIndex={plot.targets && plot.targets.paths.length <= 24 ? 0 : -1}
                      role="button"
                      aria-label={`Show calculation for ${label}`}
                      onClick={() => inspect(i, j)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          inspect(i, j);
                        }
                      }}
                    >
                      <title>{label}</title>
                    </path>
                  );
                })}
              </svg>
            )}
          </>
        )}
        {loading && plot && (
          <div className="plot-overlay">
            <Loader message="Updating preview…" />
          </div>
        )}
      </div>
      <div className="plot-origin">
        <div className="rb-row">
          {s?.sql ? <Database size={15} /> : <FileSpreadsheet size={15} />}
          <strong className="ellipsis" title={title}>
            {title}
          </strong>
          <div className="spacer" />
          {s && (s.project || s.path) && (
            <button
              className="link rb-row"
              type="button"
              disabled={blocked}
              onClick={() => visit(s)}
            >
              Open source
              <ArrowUpRight size={13} />
            </button>
          )}
        </div>
        {plot && !error && (
          <p>
            {plot.data.inputRows.toLocaleString()} input{" "}
            {plot.data.inputRows === 1 ? "row" : "rows"} ·{" "}
            {plot.data.labels.length.toLocaleString()}{" "}
            {plot.data.labels.length === 1 ? "category" : "categories"} · {plot.data.series.length}{" "}
            series
          </p>
        )}
        {s?.sql && (
          <details>
            <summary>Query and sources</summary>
            <pre>{s.sql}</pre>
            {s.sources?.map((f, i) => (
              <p key={`${f.path}-${i}`}>
                <button
                  type="button"
                  className="link"
                  disabled={blocked || !f.path}
                  onClick={() => visit(f)}
                >
                  {i === 0 ? "data" : `data${i + 1}`} ·{" "}
                  {[f.path ? basename(f.path) : "Unavailable file", f.sheet, f.range]
                    .filter(Boolean)
                    .join(" · ")}
                </button>
              </p>
            ))}
          </details>
        )}
      </div>
    </div>
  );
}
