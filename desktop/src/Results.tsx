import { ChartColumn, ChevronLeft, ChevronRight, Download, Expand } from "lucide-react";
import Papa from "papaparse";
import { useEffect, useRef, useState } from "react";
import { asError, basename, type Proposal, type QueryResult, type Row } from "./bridge";
import type { ChartSource } from "./charts";
import { exportDataset } from "./datasets";
import { InlineDiff } from "./diff";
import { IconButton, Modal } from "./ui";
import type { ReviewAction, Workbench } from "./workbench";

export function DataTable({
  columns,
  rows,
  inspect,
}: {
  columns: string[];
  rows: Row[];
  inspect?: (row: number, series: number) => void;
}) {
  const [page, goto] = useState(0);
  const size = 50;
  const max = Math.max(0, Math.ceil(rows.length / size) - 1);
  const offset = Math.min(max, page) * size;
  return (
    <>
      <div className="result-data">
        <table>
          <thead>
            <tr>
              {columns.map((c, i) => (
                <th key={i}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(offset, offset + size).map((row, i) => (
              <tr key={i}>
                {row.map((cell, j) => (
                  <td key={j}>
                    {inspect && j > 0 ? (
                      <button
                        type="button"
                        title="Show calculation"
                        className="calc-value"
                        onClick={() => inspect(offset + i, j - 1)}
                      >
                        {cell === null ? "—" : String(cell)}
                      </button>
                    ) : cell === null ? (
                      <em>NULL</em>
                    ) : (
                      String(cell)
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > size && (
        <div className="rb-row pager">
          <IconButton
            icon={ChevronLeft}
            label="Previous page"
            disabled={offset === 0}
            onClick={() => goto(Math.min(max, page) - 1)}
          />
          <span>
            {offset + 1}–{Math.min(rows.length, offset + size)} of {rows.length.toLocaleString()}
          </span>
          <IconButton
            icon={ChevronRight}
            label="Next page"
            disabled={page >= max}
            onClick={() => goto(page + 1)}
          />
        </div>
      )}
    </>
  );
}

export function Result({
  wb,
  result,
  source,
  onSave,
}: {
  wb: Workbench;
  result: QueryResult;
  source?: ChartSource;
  onSave?: () => void;
}) {
  const [expanded, toggle] = useState(false);
  const [saving, setSaving] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const full = result.engine === "duckdb" && !!source?.sources?.length;
  function download() {
    if (full && source?.sources) {
      const abort = new AbortController();
      controller.current = abort;
      setSaving(true);
      void exportDataset(source.sources, result.sql, "Query results.csv", abort.signal)
        .then((message) => {
          if (message) wb.say(message);
        })
        .catch(wb.report)
        .finally(() => {
          controller.current = null;
          setSaving(false);
        });
      return;
    }
    const csv = Papa.unparse(
      { fields: result.columns, data: result.rows },
      { escapeFormulae: true },
    );
    const previous = wb.active;
    void wb.create("csv", new TextEncoder().encode(csv), "Query results.csv").then(() => {
      if (wb.active !== previous) onSave?.();
    });
  }
  const plot = wb.features.charts && source && result.rows.length > 0 && result.resultHash && (
    <button
      type="button"
      className="rb-btn"
      aria-label="Create chart from results"
      disabled={result.truncated}
      title={
        result.truncated
          ? "Filter or aggregate the query to chart the complete result."
          : "Create chart from results"
      }
      onClick={() => {
        toggle(false);
        wb.openChart({
          source: {
            ...source,
            engine: result.engine,
            sql: result.sql,
            proposalId: result.proposalId,
            resultHash: result.resultHash,
          },
        });
      }}
    >
      <ChartColumn size={14} />
      Create chart
    </button>
  );
  const grid = <DataTable columns={result.columns} rows={result.rows} />;
  return (
    <div className="query-result">
      <div className="rb-row">
        <strong>
          {result.rows.length.toLocaleString()} {result.rows.length === 1 ? "row" : "rows"}
          {result.truncated ? " · limited" : ""}
        </strong>
        <div className="spacer" />
        {plot}
        {full ? (
          <button
            type="button"
            className="rb-btn"
            onClick={saving ? () => controller.current?.abort() : download}
          >
            <Download size={14} />
            {saving ? "Cancel export" : "Export all rows"}
          </button>
        ) : (
          <IconButton label="Save displayed results as CSV" icon={Download} onClick={download} />
        )}
        <IconButton label="Expand results" icon={Expand} onClick={() => toggle(true)} />
      </div>
      {result.selectedRows != null && (
        <p className="query-detail">
          {result.selectedRows.toLocaleString()} selected for enrichment
        </p>
      )}
      {result.proposalId && <p className="query-detail">Includes proposed columns</p>}
      {grid}
      <details>
        <summary>Query and sources</summary>
        <p>
          SQL results have no verified mapping to individual input rows. Check the query and source
          versions.
        </p>
        <pre>{result.sql}</pre>
        {result.sources.map((s) => (
          <p key={s.alias}>
            <code>{s.alias}</code> · {s.file} · {s.rows} {s.rows === 1 ? "row" : "rows"}
            {s.revision && (
              <>
                {" "}
                · Revision <code title={s.revision}>{s.revision.slice(0, 10)}</code>
              </>
            )}
          </p>
        ))}
      </details>
      {expanded && (
        <Modal title="Query results" close={() => toggle(false)} wide>
          {grid}
          <div className="modal-actions">
            {plot}
            <button
              type="button"
              className="rb-btn"
              disabled={saving}
              onClick={() => {
                toggle(false);
                download();
              }}
            >
              <Download size={15} />
              {full ? "Export all rows" : "Save as CSV"}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
function ReviewDiffTable({ changes }: { changes: Proposal["preview"] }) {
  const [page, goto] = useState(0);
  const size = 50;
  const max = Math.max(0, Math.ceil(changes.length / size) - 1);
  const offset = Math.min(max, page) * size;
  return (
    <>
      <div className="result-data">
        <table>
          <thead>
            <tr>
              <th>Location</th>
              <th>Before</th>
              <th>After</th>
            </tr>
          </thead>
          <tbody>
            {changes.slice(offset, offset + size).map((change, i) => (
              <tr key={offset + i}>
                <td>{change.at}</td>
                <td>
                  <span className="diff-text">
                    <InlineDiff before={change.before} after={change.after} side="before" />
                  </span>
                </td>
                <td>
                  <span className="diff-text">
                    <InlineDiff before={change.before} after={change.after} side="after" />
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {changes.length > size && (
        <div className="rb-row pager">
          <IconButton
            icon={ChevronLeft}
            label="Previous page"
            disabled={offset === 0}
            onClick={() => goto(Math.max(0, Math.min(max, page) - 1))}
          />
          <span>
            {offset + 1}–{Math.min(changes.length, offset + size)} of {changes.length}
          </span>
          <IconButton
            icon={ChevronRight}
            label="Next page"
            disabled={Math.min(max, page) >= max}
            onClick={() => goto(Math.min(max, page + 1))}
          />
        </div>
      )}
    </>
  );
}
export function Review({
  wb,
  item,
  focused,
}: {
  wb: Workbench;
  item: Proposal;
  focused?: boolean;
}) {
  const [expanded, show] = useState(false);
  const [busy, working] = useState(false);
  const [error, fail] = useState("");
  const changes = item.preview;
  const close = () => (focused ? wb.closeReview() : show(false));
  async function decide(action: ReviewAction) {
    working(true);
    fail("");
    try {
      if (await wb.review(item, action)) close();
    } catch (e) {
      fail(asError(e));
    } finally {
      working(false);
    }
  }
  return (
    <>
      {!focused && (
        <div className="review-note">
          <strong className="ellipsis" title={item.path}>
            {basename(item.path)}
          </strong>
          <p>
            {changes.length} proposed {changes.length === 1 ? "change" : "changes"}
          </p>
          <button type="button" className="rb-btn" onClick={() => show(true)}>
            Review changes
          </button>
        </div>
      )}
      {(focused || expanded) && (
        <Modal title={`Changes to ${basename(item.path)}`} close={() => !busy && close()} wide>
          <p>{item.path}</p>
          <button
            type="button"
            className="link"
            onClick={() => wb.copyLink({ kind: "review", id: item.id })}
          >
            Copy review link
          </button>
          <ReviewDiffTable changes={changes} />
          <p>
            Keep a local version to continue editing without changing the original. You can compare
            versions or restore an earlier one in Version history.
          </p>
          {error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )}
          <div className="modal-actions review-actions">
            <button
              className="rb-btn danger"
              type="button"
              disabled={busy}
              onClick={() => decide("reject")}
            >
              Reject
            </button>
            <button
              className="rb-btn"
              type="button"
              disabled={busy}
              onClick={() => decide("replace")}
            >
              Replace original
            </button>
            <button className="rb-btn" type="button" disabled={busy} onClick={() => decide("copy")}>
              Save a copy
            </button>
            <button
              className="rb-btn primary"
              type="button"
              disabled={busy}
              onClick={() => decide("keep")}
            >
              Keep as new version
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

type Chart = { title?: string; labels: string[]; values: number[]; type: "pie" | "bar" | "line" };
export function ChartView({ chart }: { chart: Chart }) {
  if (
    !Array.isArray(chart.labels) ||
    !Array.isArray(chart.values) ||
    !chart.values.length ||
    chart.values.some((v) => !Number.isFinite(v))
  )
    return null;
  const values = chart.values.slice(0, 48);
  const labels = values.map((_, i) => String(chart.labels[i] ?? i + 1));
  const min = Math.min(0, ...values),
    max = Math.max(0, ...values),
    span = max - min || 1;
  const y = (value: number) => 125 - ((value - min) / span) * 112;
  const step = 300 / values.length;
  const colors = ["#2e63b5", "#ea7040", "#268066", "#9259b0", "#d4a13b", "#37899f"];
  const total = values.reduce((a, b) => a + b, 0);
  const pie = chart.type === "pie" && min >= 0 && total > 0;
  const title = String(chart.title || "Chart");
  return (
    <figure className="answer-chart">
      <figcaption>{title}</figcaption>
      <svg viewBox="0 0 320 136" role="img" aria-label={title}>
        <title>{title}</title>
        {!pie && <line x1={10} x2={310} y1={y(0)} y2={y(0)} stroke="#c5cad3" />}
        {chart.type === "line" && (
          <polyline
            stroke={colors[0]}
            strokeWidth="2.5"
            fill="none"
            points={values.map((v, i) => [10 + (i + 0.5) * step, y(v)].join(",")).join(" ")}
          />
        )}
        {values.map((v, i) => {
          const label = `${labels[i]} · ${v.toLocaleString()}`;
          const x = 10 + (i + 0.5) * step;
          if (pie)
            return (
              <circle
                key={i}
                cx="160"
                cy="68"
                r="46"
                strokeWidth="31"
                pathLength="100"
                fill="none"
                stroke={colors[i % colors.length]}
                strokeDasharray={`${(100 * v) / total} 100`}
                strokeDashoffset={(-100 * values.slice(0, i).reduce((a, b) => a + b, 0)) / total}
                transform="rotate(-90,160,68)"
              >
                <title>{label}</title>
              </circle>
            );
          if (chart.type === "line")
            return (
              <circle key={i} cx={x} cy={y(v)} r="3" fill={colors[0]}>
                <title>{label}</title>
              </circle>
            );
          return (
            <rect
              key={i}
              x={x - step * 0.36}
              y={Math.min(y(v), y(0))}
              height={Math.abs(y(v) - y(0))}
              width={step * 0.72}
              rx="2"
              fill={colors[0]}
            >
              <title>{label}</title>
            </rect>
          );
        })}
      </svg>
      <div className="chart-values">
        {values.map((v, i) => (
          <div key={i} className="rb-row">
            <span style={{ background: colors[pie ? i % colors.length : 0] }} />
            {labels[i]}
            <b>{v.toLocaleString()}</b>
          </div>
        ))}
      </div>
    </figure>
  );
}
