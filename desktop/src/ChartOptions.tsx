import { ChartBar, ChartColumn, ChartLine, ChartPie, ChevronDown, RotateCcw } from "lucide-react";
import type { ChartPreview, ChartSource, ChartSpec } from "./charts";

const types = [
  ["column", "Column", ChartColumn],
  ["bar", "Bar", ChartBar],
  ["line", "Line", ChartLine],
  ["pie", "Pie", ChartPie],
] as const;
const methods = [
  ["none", "No aggregation"],
  ["sum", "Sum"],
  ["average", "Average"],
  ["count", "Count rows"],
  ["min", "Minimum"],
  ["max", "Maximum"],
] as const;
const sorting = [
  ["source", "Source order"],
  ["valueDesc", "Highest first"],
  ["valueAsc", "Lowest first"],
  ["label", "Category A–Z"],
] as const;
export const titleFor = (s: ChartSpec) => (s.aggregation === "count" ? "Count" : s.y.join(", "));

export function Options({
  spec,
  plot,
  change,
  reset,
  disabled,
}: {
  spec: ChartSpec;
  plot: ChartPreview;
  change: (s: ChartSpec) => void;
  reset: () => void;
  disabled: boolean;
}) {
  const { columns, numeric } = plot;
  const count = spec.aggregation === "count";
  function patch(fields: Partial<ChartSpec>) {
    const next = { ...spec, ...fields };
    if (next.type === "pie") next.y = next.y.slice(0, 1);
    if (next.aggregation === "count") next.y = [];
    else if (!next.y.length && count)
      next.y = [numeric.find((name) => name !== next.x) ?? numeric[0]].filter(Boolean);
    if (fields.x !== undefined && spec.xTitle === spec.x) next.xTitle = next.x;
    if ((fields.y || fields.type || fields.aggregation) && spec.yTitle === titleFor(spec))
      next.yTitle = titleFor(next);
    if (fields.title === undefined && spec.title === `${titleFor(spec)} by ${spec.x}`)
      next.title = `${titleFor(next)} by ${next.x}`;
    change(next);
  }
  return (
    <fieldset disabled={disabled} className="plot-config">
      <div className="rb-row plot-section">
        Chart type <div className="spacer" />
        <button type="button" className="rb-row reset-plot" onClick={reset}>
          <RotateCcw size={12} />
          Reset
        </button>
      </div>
      <div className="plot-types">
        {types.map(([id, label, Icon]) => (
          <button
            type="button"
            key={id}
            aria-pressed={spec.type === id}
            onClick={() => patch({ type: id })}
          >
            <Icon size={21} />
            <span>{label}</span>
          </button>
        ))}
      </div>
      <label className="field">
        Chart title
        <input
          value={spec.title}
          maxLength={256}
          onChange={(e) => patch({ title: e.target.value })}
        />
      </label>
      <label className="field">
        Category
        <select aria-label="Category" value={spec.x} onChange={(e) => patch({ x: e.target.value })}>
          {columns.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        Aggregation
        <select
          value={spec.aggregation}
          onChange={(e) => patch({ aggregation: e.target.value as ChartSpec["aggregation"] })}
        >
          {methods.map(([v, label]) => (
            <option value={v} key={v} disabled={v !== "count" && !numeric.length}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {count ? (
        <p className="muted">Each row counts once, including rows with blank values.</p>
      ) : (
        <div className="plot-values">
          <span className="plot-section">Values</span>
          <div className="plot-series">
            {numeric.map((n) => (
              <label key={n} className="rb-row">
                <input
                  type={spec.type === "pie" ? "radio" : "checkbox"}
                  name="chart-series"
                  value={n}
                  checked={spec.y.includes(n)}
                  disabled={!spec.y.includes(n) && spec.y.length >= 16}
                  onChange={(e) =>
                    patch({
                      y:
                        spec.type === "pie"
                          ? [n]
                          : e.target.checked
                            ? [...spec.y, n]
                            : spec.y.filter((v) => v !== n),
                    })
                  }
                />
                <span className="ellipsis" title={n}>
                  {n}
                </span>
              </label>
            ))}
          </div>
        </div>
      )}
      <label className="field">
        Sort order
        <select
          value={spec.sort}
          onChange={(e) => patch({ sort: e.target.value as ChartSpec["sort"] })}
        >
          {sorting.map(([v, label]) => (
            <option value={v} key={v}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <details className="plot-labels">
        <summary>
          Axis titles
          <ChevronDown size={14} />
        </summary>
        <label className="field">
          Category title
          <input
            value={spec.xTitle}
            maxLength={256}
            onChange={(e) => patch({ xTitle: e.target.value })}
          />
        </label>
        <label className="field">
          Value title
          <input
            value={spec.yTitle}
            maxLength={256}
            onChange={(e) => patch({ yTitle: e.target.value })}
          />
        </label>
      </details>
    </fieldset>
  );
}

export function TableOptions({
  source,
  range,
  disabled,
  change,
  selection,
}: {
  source: ChartSource;
  range: string;
  disabled: boolean;
  change: (next: ChartSource) => void;
  selection?: string;
}) {
  return (
    <fieldset disabled={disabled} className="plot-scope">
      <label className="field">
        Range in {source.sheet || source.name || "table"}
        <input
          placeholder={source.sheet ? "Entire sheet" : "Entire table"}
          value={range}
          onChange={(e) =>
            change({ ...source, range: e.target.value.toUpperCase().trim() || undefined })
          }
        />
      </label>
      {selection && (
        <button
          type="button"
          className="link"
          onClick={() => change({ ...source, range: range ? undefined : selection })}
        >
          {range ? `Use entire ${source.sheet ? "sheet" : "table"}` : `Use selection ${selection}`}
        </button>
      )}
      <label className="rb-row">
        <input
          type="checkbox"
          checked={source.header !== false}
          onChange={(e) => change({ ...source, header: e.target.checked })}
        />
        First row contains headers
      </label>
    </fieldset>
  );
}
