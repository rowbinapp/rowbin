import { Check, Download, FileSpreadsheet, Link2, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { checkProject } from "./actionScope";
import { asError, basename, column, copyText, destination, rpc } from "./bridge";
import { ChartAgent } from "./ChartAgent";
import { Options, TableOptions } from "./ChartOptions";
import {
  type ChartPreview,
  type ChartRequest,
  type ChartSource,
  type ChartSpec,
  chart,
  type SavedChart,
} from "./charts";
import { cancelAnalysis } from "./datasets";
import { PlotArea } from "./PlotArea";
import { Modal } from "./ui";
import type { Workbench } from "./workbench";

type Request = Exclude<ChartRequest, { library: true }>;
function excelRange(plot: ChartPreview) {
  const { spec, source: s, columns } = plot;
  const where = (s.range ?? s.usedRange)?.match(/^([A-Z]+)(\d+):[A-Z]+(\d+)$/i);
  if (
    !where ||
    s.kind !== "xlsx" ||
    s.proposalId ||
    s.header === false ||
    !s.sheet ||
    spec.x !== columns[0] ||
    spec.sort !== "source" ||
    spec.aggregation !== "none" ||
    !spec.y.length ||
    !spec.y.every((v, i) => v === columns[i + 1])
  )
    return;
  const start =
    Array.from(where[1].toUpperCase()).reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
  return `${where[1] + where[2]}:${column(start + spec.y.length)}${where[3]}`;
}

export function ChartStudio({ wb, request }: { wb: Workbench; request: Request }) {
  const context = "context" in request ? request.context : undefined;
  const file = context?.files[0];
  const [base, saveBase] = useState<SavedChart>();
  const [plot, draw] = useState<ChartPreview>();
  const [source, bind] = useState<ChartSource>();
  const [spec, edit] = useState<ChartSpec>();
  const [busy, wait] = useState(false);
  const [loading, load] = useState(true);
  const [error, fail] = useState("");
  const [warning, warn] = useState("");
  const [notice, say] = useState("");
  const [refreshing, compare] = useState(false);
  const [previous, showPrevious] = useState(false);
  const [agent, ask] = useState(false);
  const [dirty, modified] = useState(false);
  const version = useRef(0);
  const analysis = useRef<string | undefined>(undefined);
  const cancelPreview = useCallback(() => {
    const id = analysis.current;
    analysis.current = undefined;
    if (id) void cancelAnalysis(id).catch(() => {});
  }, []);
  const calculate = useCallback(
    async (action: "preview" | "refresh", args: Record<string, unknown>) => {
      cancelPreview();
      const analysisId = crypto.randomUUID();
      analysis.current = analysisId;
      try {
        return await chart<ChartPreview>(action, { ...args, analysisId });
      } finally {
        if (analysis.current === analysisId) analysis.current = undefined;
      }
    },
    [cancelPreview],
  );
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const draft = base?.status === "draft";
  const blocked = busy || (!!base?.stale && !refreshing);
  const snapshot = previous ? base : plot;
  const valid = !!plot && !loading && !busy && !error;
  const correct = valid && !blocked;
  const options = { id: base?.id, version: base?.version };
  const orig = "id" in request;
  const title = base
    ? draft
      ? "Review chart"
      : "Saved chart"
    : orig
      ? "Opening chart"
      : "Create chart";

  const mark = useCallback((c: SavedChart) => {
    version.current++;
    clearTimeout(timer.current);
    saveBase(c);
    draw(c);
    bind(c.source);
    edit(c.spec);
    modified(false);
    compare(false);
    showPrevious(false);
    fail("");
    warn("");
    load(false);
  }, []);
  useEffect(() => {
    let active = true;
    const initial = version.current;
    async function start() {
      if ("id" in request) {
        const c = await chart("get", { id: request.id });
        if (active) mark(c);
        return;
      }
      let input: ChartSource;
      if ("source" in request) input = request.source;
      else {
        const project = checkProject(wb, request.context);
        if (project) {
          const filters = request.context.register;
          input = {
            ...project,
            registerOptions:
              filters && (filters.filter || filters.sort || filters.kind) ? filters : undefined,
          };
        } else {
          const f = request.context.files[0];
          if (!f) throw Error("Open a dataset, CSV or workbook first.");
          input = {
            ...(await f.source(f.useSelection)),
            engine: f.doc.meta.engine,
            search: f.doc.datasetView?.search,
            kind: f.doc.meta.kind,
            name: f.doc.meta.name,
          };
        }
      }
      if (!active) return;
      bind(input);
      const c = await calculate("preview", {
        source: input,
        spec: "spec" in request ? request.spec : undefined,
      });
      if (!active || version.current !== initial) return;
      draw(c);
      bind(c.source);
      edit(c.spec);
      load(false);
    }
    void start().catch((e) => {
      if (active && version.current === initial) {
        fail(asError(e));
        load(false);
      }
    });
    return () => {
      active = false;
      version.current++;
      clearTimeout(timer.current);
      cancelPreview();
    };
  }, [request, wb, mark, calculate, cancelPreview]);

  function preview(s: ChartSource | undefined, settings?: ChartSpec, fromAgent = false) {
    if (!s) return;
    const n = ++version.current;
    clearTimeout(timer.current);
    cancelPreview();
    fail("");
    warn("");
    say("");
    modified(true);
    load(true);
    bind(s);
    if (settings) edit(settings);
    timer.current = setTimeout(async () => {
      try {
        const next = await calculate("preview", { source: s, spec: settings });
        if (n !== version.current) return;
        draw(next);
        bind(next.source);
        edit(next.spec);
        if (fromAgent) say("Suggestion ready for review");
      } catch (e) {
        if (n === version.current) fail(asError(e));
      } finally {
        if (n === version.current) load(false);
      }
    }, 140);
  }
  async function run(work: () => Promise<void>) {
    if (busy) return;
    warn("");
    say("");
    wait(true);
    try {
      await work();
    } catch (e) {
      warn(asError(e));
    } finally {
      wait(false);
    }
  }
  function close() {
    if (!busy) wb.openChart();
  }
  async function commit(asNew = false) {
    if (!correct || !plot) return;
    const result = await chart(draft ? "accept" : base ? "update" : "create", {
      ...options,
      asNew,
      source: plot.source,
      spec: plot.spec,
    });
    mark(result);
    say(
      wb.features.charts
        ? "Chart saved. Reopen it from Home → Chart library."
        : "Chart saved. Turn on Charts in Settings → Features to browse saved charts.",
    );
    await wb.inbox();
  }
  async function refresh() {
    const next = await calculate("refresh", options);
    draw(next);
    bind(next.source);
    edit(next.spec);
    compare(true);
    showPrevious(false);
    fail("");
  }
  async function download(format: "png" | "svg") {
    if (!base) return;
    const filename = `${base.spec.title.replace(/[/\\:*?"<>|]/g, "-").slice(0, 128) || "Chart"}.${format}`;
    const path = await destination(format, filename);
    if (!path) return;
    await chart("export", { ...options, format, destination: path });
    say(`Exported ${basename(path)}`);
  }
  async function dismiss() {
    await chart("dismiss", options);
    await wb.inbox();
    wb.openChart();
  }
  async function openSource(source?: ChartSource) {
    if (!source) return;
    if (!source.project && !source.path)
      throw Error("Source unavailable. Reopen the file in the explorer.");
    const { appLink } = await rpc<{ appLink: string }>(
      "link",
      source.project
        ? {
            kind: "project",
            id: source.project,
            view: source.view,
            registerOptions: source.registerOptions,
          }
        : {
            kind: "file",
            path: source.path,
            sheet: source.sheet,
            range: base?.stale ? undefined : source.range,
            revision: base?.stale ? undefined : source.revision,
          },
    );
    wb.openChart();
    wb.dismissActions();
    await wb.navigateLink(appLink);
  }
  async function insert() {
    if (!plot || !correct) return;
    const s = plot.source;
    const range = excelRange(plot);
    const doc = wb.tabs.find((d) => d.path === s.path);
    if (!doc || !range)
      throw Error(
        "Open the source workbook, then select adjacent columns and use source order with no aggregation.",
      );
    await doc.settle();
    if (doc.meta.revision !== s.revision || doc.meta.conflict)
      throw Error("Workbook changed. Reopen your chart before inserting.");
    await wb.change(doc, [
      {
        type: "addChart",
        chartType: plot.spec.type,
        range,
        sheet: s.sheet,
        title: plot.spec.title,
      },
    ]);
    wb.openChart();
    wb.dismissActions();
    wb.select(doc);
    wb.say("Inserted into the workbook draft");
  }
  const workbook = source?.kind === "xlsx" && !source.proposalId && !!plot && !draft && !refreshing;
  const native = workbook && excelRange(plot) && wb.tabs.some((t) => t.path === source.path);
  const table =
    !base &&
    source &&
    source.engine !== "duckdb" &&
    !source.project &&
    !source.sql &&
    !source.proposalId;
  const reset = () => {
    if (base) mark(base);
    else preview(source);
    say("");
  };
  const message = warning || notice;
  return (
    <Modal title={title} wide close={close}>
      <div className="chart-studio">
        {base && (
          <div className="chart-state rb-row">
            <span className={`chart-tag${draft ? "" : " stored"}`}>
              {draft ? (base.parent ? "Agent update" : "Agent draft") : `Version ${base.version}`}
            </span>
            <span className="ellipsis">
              {draft
                ? "Review before saving. Your files are unchanged."
                : new Date(base.updated).toLocaleString()}
            </span>
            <div className="spacer" />
            <button
              type="button"
              className="rb-btn"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await copyText(base.appLink);
                  say("Chart link copied");
                })
              }
            >
              <Link2 size={14} />
              Copy link
            </button>
            <button
              type="button"
              className="rb-btn"
              disabled={busy || dirty || refreshing}
              onClick={() => run(refresh)}
            >
              <RefreshCw size={14} />
              Refresh
            </button>
          </div>
        )}
        {base?.stale && !refreshing && (
          <div className="source-stale">
            Source changed or unavailable. You’re viewing the last saved result. Refresh to preview
            current data.
          </div>
        )}
        {base && refreshing && (
          <div className="source-stale rb-row">
            <span>Review the refreshed result before replacing the saved data.</span>
            <div className="spacer" />
            <div className="segmented">
              <button type="button" aria-pressed={previous} onClick={() => showPrevious(true)}>
                Last result
              </button>
              <button type="button" aria-pressed={!previous} onClick={() => showPrevious(false)}>
                Refreshed
              </button>
            </div>
          </div>
        )}
        <div className="plot-layout">
          <div className="plot-sidebar">
            {plot && spec && (
              <Options
                spec={previous && base ? base.spec : spec}
                plot={snapshot ?? plot}
                disabled={blocked || refreshing}
                reset={reset}
                change={(next) => preview(source, next)}
              />
            )}
            {table && (
              <TableOptions
                source={source}
                disabled={busy}
                range={source.range ?? ""}
                selection={file?.useSelection ? file.area.range : undefined}
                change={(next) => preview(next)}
              />
            )}
            {source?.search && <p className="muted">Rows matching “{source.search}”</p>}
            {!plot && !table && !busy && (
              <p className="muted">Choose a table, a project view or a complete SQL result.</p>
            )}
          </div>
          <PlotArea
            plot={snapshot}
            inspect={
              snapshot &&
              (snapshot.source.sql || ["count", "sum"].includes(snapshot.spec.aggregation))
                ? (row, j) => {
                    const series = snapshot.data.series.map((s) => s.name);
                    const categories = snapshot.data.labels;
                    wb.showCalculation({
                      op: "chart",
                      title: snapshot.spec.title,
                      categories,
                      series,
                      params: {
                        ...(snapshot === base
                          ? options
                          : { source: snapshot.source, spec: snapshot.spec }),
                        category: categories[row],
                        series: series[j],
                      },
                    });
                  }
                : undefined
            }
            source={previous ? base?.source : source}
            error={error}
            loading={loading}
            blocked={busy}
            visit={(target) => run(() => openSource(target))}
            agent={!draft && !refreshing && !blocked ? () => ask(true) : undefined}
          />
        </div>
        {workbook && (
          <p className="workbook-note muted">
            {native
              ? "Inserting a native Excel chart reloads the workbook draft and resets its undo history."
              : "To insert into Excel, open this workbook and use a header row, first-column categories, adjacent values, source order and no aggregation."}
          </p>
        )}
        {message && (
          <div
            role={warning ? "alert" : "status"}
            className={warning ? "form-error" : "plot-message"}
          >
            {!warning && <Check size={14} />}
            {message}
          </div>
        )}
        <div className="plot-footer rb-row">
          {refreshing ? (
            <>
              <button type="button" className="rb-btn" disabled={busy} onClick={reset}>
                Keep last result
              </button>
              <div className="spacer" />
              <button
                type="button"
                className="rb-btn primary"
                disabled={!correct || previous}
                onClick={() =>
                  run(async () => {
                    if (!plot) return;
                    const next = await chart("update", {
                      ...options,
                      source: plot.source,
                      spec: plot.spec,
                    });
                    mark(next);
                    say("Refreshed");
                    await wb.inbox();
                  })
                }
              >
                Use refreshed data
              </button>
            </>
          ) : (
            <>
              {base && !draft && (
                <>
                  <button
                    type="button"
                    className="rb-btn"
                    aria-label="Export PNG"
                    disabled={busy || dirty}
                    onClick={() => run(() => download("png"))}
                  >
                    <Download size={14} />
                    PNG
                  </button>
                  <button
                    type="button"
                    className="rb-btn"
                    aria-label="Export SVG"
                    disabled={busy || dirty}
                    onClick={() => run(() => download("svg"))}
                  >
                    SVG
                  </button>
                </>
              )}
              {draft && (
                <button
                  type="button"
                  className="rb-btn danger"
                  disabled={busy}
                  onClick={() => run(dismiss)}
                >
                  Dismiss
                </button>
              )}
              <div className="spacer" />
              {workbook && (
                <button
                  type="button"
                  className="rb-btn"
                  disabled={!correct || !native}
                  onClick={() => run(insert)}
                >
                  <FileSpreadsheet size={15} />
                  Insert into workbook
                </button>
              )}
              {base && !draft && source?.project && (
                <button
                  type="button"
                  className="rb-btn"
                  disabled={busy || dirty}
                  onClick={() =>
                    run(async () => {
                      await wb.projects.addChart(source.project ?? "", base.id);
                      wb.openChart();
                      wb.dismissActions();
                    })
                  }
                >
                  <Plus size={15} />
                  Add to overview
                </button>
              )}
              {draft && base?.parent && (
                <button
                  type="button"
                  className="rb-btn"
                  disabled={!correct}
                  onClick={() => run(() => commit(true))}
                >
                  Save as new
                </button>
              )}
              {!draft && (
                <button type="button" className="rb-btn" disabled={busy} onClick={close}>
                  {base && !dirty ? "Done" : "Cancel"}
                </button>
              )}
              {(!base || draft || dirty) && (
                <button
                  type="button"
                  className="rb-btn primary"
                  disabled={!correct}
                  onClick={() => run(() => commit())}
                >
                  {draft && base?.parent
                    ? "Accept update"
                    : base && !draft
                      ? "Save changes"
                      : "Save chart"}
                </button>
              )}
            </>
          )}
        </div>
      </div>
      {agent && plot && (
        <ChartAgent
          wb={wb}
          plot={plot}
          close={() => ask(false)}
          apply={(s) => preview(source, s, true)}
        />
      )}
    </Modal>
  );
}
