import { ArrowUpRight, Calculator, ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import { asError, rpc } from "./bridge";
import { cancelAnalysis } from "./datasets";
import { type Filter, filterOperators } from "./projects/model";
import { IconButton, Loader, Modal } from "./ui";
import type { Workbench } from "./workbench";
import "./calculation.css";

export type CalculationRequest = {
  op: "project" | "chart" | "datasetCalculation";
  params: Record<string, unknown>;
  title: string;
  review?: boolean;
  categories?: string[];
  series?: string[];
};
type Amount = number | string | null;
type Line = {
  name: string;
  value: Amount;
  currency?: string;
  reason?: string;
  field?: string;
  proposed?: unknown;
  previous?: unknown;
  manual?: boolean;
  cell?: string;
  revision?: string;
  appLink?: string;
  evidence?: { name?: string; cell?: string; location?: string; revision?: string };
};
const sections = { included: "Included", review: "Needs review", filtered: "Filtered out" };
type Section = keyof typeof sections;
export type Report = {
  category?: string;
  series?: string;
  measure?: string;
  value: Amount;
  currency?: string;
  excludedValue?: Amount;
  totals?: { currency: string; value: Amount; excludedValue?: Amount }[];
  counts: Record<Section, number>;
  items: Line[];
  hasMore: boolean;
  revision?: string;
  sourceName?: string;
  view?: string;
  filters?: Filter[];
  kind?: string;
  filter?: string;
  search?: string;
  epoch?: number;
  stale?: boolean;
  unavailable?: string;
  sql?: string;
  sources?: { name: string; revision: string }[];
};
export function amount(v: Amount, currency?: string) {
  if (v == null) return "—";
  if (typeof v === "number" && currency && /^[A-Z]{3}$/.test(currency))
    return v.toLocaleString(undefined, { style: "currency", currency, maximumFractionDigits: 12 });
  return [
    typeof v === "number" ? v.toLocaleString(undefined, { maximumFractionDigits: 12 }) : v,
    currency,
  ]
    .filter(Boolean)
    .join(" ");
}

const pageSize = 50;
export function Calculation({ wb, request }: { wb: Workbench; request: CalculationRequest }) {
  const { op, params, title, categories, series } = request;
  const [category, group] = useState(params.category as string | undefined);
  const [measure, select] = useState(params.series as string | undefined);
  const [section, show] = useState<Section>(request.review ? "review" : "included");
  const [offset, move] = useState(0);
  const [result, set] = useState<{ key: string; data?: Report; error?: string }>();
  const key = JSON.stringify({
    ...params,
    action: op === "datasetCalculation" ? undefined : "calculation",
    section,
    category,
    series: measure,
    limit: pageSize,
    offset,
  });
  useEffect(() => {
    let active = true;
    const analysisId = crypto.randomUUID();
    rpc<Report>(op, { ...JSON.parse(key), analysisId }).then(
      (data) => {
        if (active) set({ key, data });
      },
      (e) => {
        if (active) set({ key, error: asError(e) });
      },
    );
    return () => {
      active = false;
      if (op !== "project") void cancelAnalysis(analysisId).catch(() => {});
    };
  }, [op, key]);
  const data = result?.key === key ? result.data : undefined;
  const error = result?.key === key ? result.error : undefined;
  function tab(s: Section) {
    show(s);
    move(0);
  }
  function open(link?: string) {
    if (!link) return;
    wb.showCalculation();
    if (wb.chart) wb.openChart();
    wb.dismissActions();
    void wb.navigateLink(link);
  }
  const scope = [
    data?.sourceName,
    data?.view,
    data?.kind,
    data?.filter || data?.search ? `“${data?.filter || data?.search}”` : null,
    ...(data?.filters ?? []).map((f) =>
      [f.field, filterOperators[f.op as keyof typeof filterOperators], f.value].join(" ").trim(),
    ),
  ].filter(Boolean);
  const parts = data?.totals?.length ? data.totals : data ? [data] : [];
  return (
    <Modal
      title="Show calculation"
      close={() => wb.showCalculation()}
      wide
      leading={<Calculator size={17} />}
    >
      <div className="calculation">
        <div className="rb-row calc-title">
          <strong>{title}</strong>
          {categories && (
            <select
              aria-label="Calculation category"
              value={category}
              onChange={(e) => {
                group(e.target.value);
                tab("included");
              }}
            >
              {categories.map((label) => (
                <option key={label}>{label}</option>
              ))}
            </select>
          )}
          {series && (
            <select
              aria-label="Calculation series"
              value={measure}
              onChange={(e) => {
                select(e.target.value);
                tab("included");
              }}
            >
              {series.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          )}
        </div>
        {error ? (
          <p role="alert" className="form-error">
            {error}
          </p>
        ) : !data ? (
          <Loader message="Checking source rows…" />
        ) : (
          <>
            <div className="calc-context">
              {scope.join(" · ")}
              {data.epoch != null && <span>Register revision {data.epoch}</span>}
              {data.revision && (
                <code title={data.revision}>Revision {data.revision.slice(0, 10)}</code>
              )}
            </div>
            {data.stale && (
              <p className="calc-alert">
                Saved result · Source changed. Refresh the chart to inspect current sources.
              </p>
            )}
            {parts.map((t) => (
              <div className="calc-total rb-row" key={t.currency ?? "value"}>
                <strong>{amount(t.value, t.currency)}</strong>
                {t.excludedValue != null && (
                  <button type="button" className="calc-alert" onClick={() => tab("review")}>
                    {amount(t.excludedValue, t.currency)} awaiting review
                  </button>
                )}
              </div>
            ))}
            {data.counts && (
              <p className="calc-coverage">
                {data.counts.included.toLocaleString()} of{" "}
                {(data.counts.included + data.counts.review).toLocaleString()} rows included
              </p>
            )}
            {data.unavailable ? (
              <>
                <p>{data.unavailable}</p>
                {data.sql && <pre>{data.sql}</pre>}
                {data.sources?.map((s) => (
                  <p key={s.name}>
                    {s.name} · {s.revision}
                  </p>
                ))}
              </>
            ) : (
              <>
                <div className="calc-tabs">
                  {(Object.keys(sections) as Section[]).map((s) => (
                    <button
                      type="button"
                      key={s}
                      aria-pressed={s === section}
                      onClick={() => tab(s)}
                    >
                      {sections[s]} <span>{data.counts[s].toLocaleString()}</span>
                    </button>
                  ))}
                </div>
                <div className="calc-list">
                  {data.items.map((row, i) => (
                    <button
                      key={i}
                      className="calc-entry"
                      type="button"
                      disabled={!row.appLink}
                      onClick={() => open(row.appLink)}
                    >
                      <span>
                        <strong>{row.name}</strong>
                        <small>
                          {[
                            row.reason,
                            row.field,
                            row.manual ? "Manual correction" : null,
                            row.evidence?.name,
                            row.cell ?? row.evidence?.cell ?? row.evidence?.location,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </small>
                        {row.proposed != null && (
                          <span>
                            {String(row.previous ?? "—")} → {String(row.proposed)}
                          </span>
                        )}
                      </span>
                      {row.revision ? (
                        <code title={row.revision}>{row.revision.slice(0, 8)}</code>
                      ) : (
                        <span />
                      )}
                      <strong>{amount(row.value, row.currency)}</strong>
                      {row.appLink && <ArrowUpRight size={14} />}
                    </button>
                  ))}
                  {!data.items.length && <p className="muted">No rows in this section.</p>}
                </div>
                {(offset > 0 || data.hasMore) && (
                  <div className="rb-row calc-pager">
                    <IconButton
                      label="Previous contributions"
                      icon={ChevronLeft}
                      disabled={!offset}
                      onClick={() => move(Math.max(0, offset - pageSize))}
                    />
                    {offset + 1}–{offset + data.items.length} of{" "}
                    {data.counts[section].toLocaleString()}
                    <IconButton
                      label="Next contributions"
                      icon={ChevronRight}
                      disabled={!data.hasMore}
                      onClick={() => move(offset + data.items.length)}
                    />
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
