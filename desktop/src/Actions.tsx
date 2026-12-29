import { ArrowLeft, Play, Plug } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { choices, type FileChoice, Menu, Sources } from "./ActionMenu";
import { type ActionRequest, capture, checkProject, type Intent } from "./actionScope";
import { asError, type JobSummary, type QueryResult, rpc } from "./bridge";
import type { List, Share } from "./Connections";
import { CopyTask } from "./CopyTask";
import type { ChartSource } from "./charts";
import { providerName } from "./modelChoices";
import { ProviderPicker } from "./ProviderPicker";
import { pathInside } from "./platform";
import { Result } from "./Results";
import { TemplatePicker } from "./TemplatePicker";
import { contextFor, fieldNames, starters } from "./templates";
import { IconButton, Modal } from "./ui";
import type { Workbench } from "./workbench";
import { showsAction } from "./workspaceFeatures";
import "./actions.css";

type Item = ReturnType<typeof choices>[number];
function covers(g: Share, request: ActionRequest, rows: FileChoice[], action: Intent) {
  if (request.project) {
    return (
      g.projects.includes(request.project.id) &&
      g.policy.projectRead !== "deny" &&
      (action === "ask" || g.policy.projectWrite !== "deny")
    );
  }
  return (
    g.policy.read !== "deny" &&
    (!(action === "transform" || action === "enrich") || g.policy.propose !== "deny") &&
    rows.every((r) => !r.include || pathInside(r.file.doc.path, g.root))
  );
}

function Task({
  wb,
  request,
  item,
  back,
}: {
  wb: Workbench;
  request: ActionRequest;
  item: Item;
  back: () => void;
}) {
  const { previous, project } = request;
  const { id: action } = item;
  const sql = action === "sql";
  const preview = action === "enrich" || (!!project && action === "extract");
  const [rows, update] = useState<FileChoice[]>(() =>
    request.files.map((file, i) => ({
      file,
      include: i === 0 || !!previous?.sources?.[i],
      selected: file.useSelection,
    })),
  );
  // A newly attached workbook may still be loading its initial sheet.
  // Fill that once, without following later selection changes behind the form.
  const loaded = rows.find(
    ({ file }) => file.doc.meta.kind === "xlsx" && !file.area.sheet && file.doc.selection.sheet,
  );
  useEffect(() => {
    if (!loaded) return;
    try {
      loaded.file.check();
      const file = capture(loaded.file.doc);
      update((list) => list.map((row) => (row === loaded ? { ...row, file } : row)));
    } catch (e) {
      fail(asError(e));
    }
  }, [loaded]);
  const [prompt, write] = useState(request.prompt ?? item.prompt);
  const [statement, edit] = useState(
    request.files[0]?.doc.datasetView?.sql ?? "SELECT * FROM data LIMIT 100",
  );
  const analysis = useRef<string | undefined>(undefined);
  const dataset = rows.some((r) => r.include && r.file.doc.meta.engine === "duckdb");
  function cancel() {
    if (analysis.current)
      void rpc("cancelAnalysis", { analysisId: analysis.current }).catch(wb.report);
  }
  useEffect(
    () => () => {
      if (analysis.current)
        void rpc("cancelAnalysis", { analysisId: analysis.current }).catch(() => {});
    },
    [],
  );
  const [fields, columns] = useState(
    () =>
      previous?.fields
        ?.map((f) => (typeof f === "string" ? f : (f as { label: string }).label))
        .join(", ") ?? "",
  );
  const [providerId, choose] = useState(previous?.provider);
  const [model, setModel] = useState(previous?.model ?? "");
  const context = contextFor(request);
  const [destination, setDestination] = useState<"client" | "provider" | undefined>(
    previous ? "provider" : undefined,
  );
  const [connections, set] = useState<Share[]>();
  const [query, result] = useState<QueryResult>();
  const [queryInput, bindQuery] = useState<ChartSource>();
  const [error, fail] = useState("");
  const [busy, working] = useState(false);
  const focus = useRef<HTMLTextAreaElement>(null);
  const newColumns = useRef<HTMLInputElement>(null);
  const provider = wb.settings?.providers.find(
    (p) => p.id === (providerId ?? wb.settings?.defaultProvider),
  );
  const configuring = !!wb.preferences;
  useEffect(() => {
    if (configuring) return;
    let active = true;
    // The parent dialog opens after this effect. Focus the first required field
    // once it is open, without stealing a later click on another control.
    queueMicrotask(() => {
      if (!active) return;
      const field = newColumns.current?.value === "" ? newColumns.current : focus.current;
      if (!field?.closest(".task-form")?.contains(document.activeElement)) field?.focus();
    });
    if (!sql) {
      void rpc<List>("shareList").then(
        (list) => {
          if (active) set(list.items);
        },
        (e) => {
          if (active) {
            set([]);
            fail(asError(e));
          }
        },
      );
    }
    return () => {
      active = false;
    };
  }, [sql, configuring]);
  const grants = connections?.filter((g) => covers(g, request, rows, action)) ?? [];
  const where = destination ?? (grants.length || !provider?.available ? "client" : "provider");
  const scope = useCallback(async () => {
    const p = checkProject(wb, request);
    if (p) return p;
    const selected = rows.filter((r) => r.include);
    if (!selected.length || selected.length > 12) throw Error("Choose one to twelve files.");
    const sources = await Promise.all(selected.map((r) => r.file.source(r.selected)));
    for (const row of selected) row.file.check();
    return { sources };
  }, [request, rows, wb]);
  function change(next: FileChoice[]) {
    update(next);
    result(undefined);
    fail("");
  }
  async function more() {
    const before = new Set(wb.tabs);
    await wb.openFiles();
    if (wb.actions !== request) return;
    const added = wb.tabs.filter((d) => !before.has(d));
    wb.select(rows[0].file.doc);
    if (added.length)
      change([
        ...rows,
        ...added.map((d) => ({ file: capture(d), include: true, selected: false })),
      ]);
  }
  function settings(page: "providers" | "access") {
    setDestination(page === "access" ? "client" : "provider");
    set(undefined);
    fail("");
    wb.configure(page);
  }
  const names = preview ? fieldNames(fields) : [];
  const goal = [prompt.trim(), names.length && `Fields to add or review – ${names.join(", ")}`]
    .filter(Boolean)
    .join("\n");
  const enough = action !== "compare" || rows.filter((r) => r.include).length >= 2;
  const ready = enough && Boolean(goal);
  const runnable = sql
    ? !!statement.trim()
    : !!provider?.available &&
      (provider.kind === "cli" || !!(model.trim() || provider.model)) &&
      ready &&
      (project || action !== "enrich" || names.length > 0);
  async function run() {
    if (busy || !runnable) return;
    working(true);
    fail("");
    try {
      const input = await scope();
      if (wb.actions !== request) return;
      if (sql) {
        result(undefined);
        const options = { ...input, sql: statement, limit: 1000 };
        bindQuery(options);
        if (dataset) analysis.current = crypto.randomUUID();
        result(
          project
            ? await wb.projects.call<QueryResult>("query", options)
            : await rpc<QueryResult>("query", { ...options, analysisId: analysis.current }),
        );
        return;
      }
      if (!provider?.available) throw Error("Choose an available provider.");
      const mode = project
        ? action === "extract"
          ? "projectExtract"
          : action === "enrich"
            ? "projectEnrich"
            : "projectChat"
        : action === "enrich"
          ? "enrich"
          : "ask";
      const job = await rpc<JobSummary>("start", {
        ...input,
        mode,
        intent: action,
        preview,
        prompt: prompt.trim(),
        provider: provider.id,
        model: model.trim() || provider.model,
        fields: names.length ? names : undefined,
      });
      if (wb.actions !== request) return;
      wb.dismissActions();
      wb.openActivity(job.id);
    } catch (e) {
      fail(asError(e));
    } finally {
      analysis.current = undefined;
      working(false);
    }
  }
  const placeholder =
    action === "ask"
      ? "What would you like to know?"
      : action === "transform"
        ? "Describe the changes you want to review…"
        : action === "view"
          ? "Which records should the view show?"
          : action === "extract"
            ? "Which fields should be extracted?"
            : action === "enrich"
              ? "Describe how to fill in each column…"
              : "Describe the desired result…";
  return (
    <Modal
      title={item.title}
      close={wb.dismissActions}
      wide={sql}
      leading={<IconButton icon={ArrowLeft} label="Actions" onClick={back} disabled={busy} />}
    >
      <div className="task-form">
        <Sources
          request={request}
          rows={rows}
          change={change}
          multiple={action !== "enrich"}
          compare={action === "compare"}
          more={more}
          sql={sql}
        />
        {sql ? (
          <div className="sql-panel">
            <p>
              {project
                ? "Query reviewed register values in data by _id, document, kind, status and field labels."
                : dataset
                  ? "DuckDB · Query data, data2 and other attached CSV, TSV or Parquet files. Use _row to trace each result to its source."
                  : "Use data for the first file and data2 for the next. Text and PDF rows have a content column. _row gives the source row or page number."}
            </p>
            <textarea
              aria-label="SQL statement"
              rows={5}
              ref={focus}
              value={statement}
              spellCheck={false}
              onChange={(e) => edit(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void run();
                }
              }}
            />
            <div className="rb-row">
              <span className="muted">Read-only · Up to 1,000 rows</span>
              <div className="spacer" />
              {busy && dataset && (
                <button className="rb-btn" type="button" onClick={cancel}>
                  Cancel
                </button>
              )}
              <button
                className="rb-btn primary"
                type="button"
                disabled={busy || !runnable}
                onClick={run}
              >
                <Play size={14} />
                Run
              </button>
            </div>
            {query && (
              <Result wb={wb} result={query} source={queryInput} onSave={wb.dismissActions} />
            )}
          </div>
        ) : (
          <>
            {preview && (
              <label className="field">
                {project ? "Fields" : "New columns"}
                <input
                  ref={project ? undefined : newColumns}
                  aria-label={project ? "Fields" : "New columns"}
                  placeholder="Industry, Headquarters, Source"
                  value={fields}
                  onChange={(e) => columns(e.target.value)}
                />
              </label>
            )}
            <div className="task-instructions">
              <div className="rb-row composer-label">
                <label htmlFor="task-prompt">Task instructions</label>
                <TemplatePicker
                  wb={wb}
                  action={action}
                  context={context}
                  instructions={prompt}
                  fields={preview ? fields : undefined}
                  disabled={busy}
                  apply={(template) => {
                    write(template.instructions);
                    if (preview && template.action !== "any")
                      columns(template.fields?.join(", ") ?? "");
                    fail("");
                    focus.current?.focus();
                  }}
                />
              </div>
              <textarea
                id="task-prompt"
                ref={focus}
                aria-label="Task instructions"
                rows={3}
                placeholder={placeholder}
                value={prompt}
                onChange={(e) => write(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && where === "provider") {
                    e.preventDefault();
                    if (!busy && runnable) void run();
                  }
                }}
              />
              {context === "table" && action === "ask" && !prompt.trim() && (
                <div className="composer-starters">
                  {starters.map((s) => (
                    <button
                      key={s.label}
                      type="button"
                      onClick={() => {
                        write(s.instructions);
                        focus.current?.focus();
                      }}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {request.recallNotice && (
              <p className="muted" role="status">
                {request.recallNotice}
              </p>
            )}
            <div className="segmented task-method">
              <button
                type="button"
                aria-pressed={where === "client"}
                onClick={() => {
                  setDestination("client");
                  fail("");
                }}
              >
                <Plug size={14} />
                MCP client
              </button>
              <button
                type="button"
                aria-pressed={where === "provider"}
                onClick={() => {
                  setDestination("provider");
                  fail("");
                }}
              >
                Run in Rowbin
              </button>
            </div>
            {!connections && (!destination || where === "client") ? (
              <p className="muted" role="status">
                Checking connections…
              </p>
            ) : where === "client" ? (
              <CopyTask
                wb={wb}
                action={action}
                grants={grants}
                scope={scope}
                goal={goal}
                ready={ready}
                settings={() => settings("access")}
              />
            ) : (
              <>
                <div className="provider-footer">
                  <ProviderPicker
                    settings={wb.settings}
                    provider={provider}
                    providerId={providerId}
                    model={model}
                    change={(id, m) => {
                      choose(id);
                      setModel(m);
                      fail("");
                    }}
                    disabled={busy}
                    configure={() => settings("providers")}
                  />
                  <button
                    className="rb-btn primary"
                    type="button"
                    disabled={busy || !runnable}
                    onClick={run}
                  >
                    <Play size={14} />
                    {preview
                      ? action === "extract"
                        ? "Preview extraction"
                        : "Preview enrichment"
                      : "Run action"}
                  </button>
                </div>
                <p className="provider-disclosure muted">
                  {provider?.available
                    ? preview
                      ? `Review the scope before sharing data with ${providerName(provider, wb.settings?.providers)}.`
                      : `Relevant content goes to ${providerName(provider, wb.settings?.providers)}. Review edits before applying.`
                    : "Choose an available model or connect a provider in the model menu."}
                </p>
              </>
            )}
          </>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

export default function Actions({ wb, request }: { wb: Workbench; request: ActionRequest }) {
  const [intent, select] = useState(request.intent);
  const items = choices(request).filter(({ id }) =>
    showsAction(wb.features, id, !!request.project),
  );
  const active = items.find((i) => i.id === intent);
  useEffect(() => {
    if (intent === "chart" && wb.features.charts && wb.actions === request) {
      wb.dismissActions();
      wb.openChart({ context: request });
    }
  }, [intent, wb, request, wb.features.charts]);
  if (intent === "chart" && wb.features.charts) return null;
  function pick(next: Intent) {
    if (next === "ocr") {
      wb.dismissActions();
      const ocr = request.files[0]?.doc.editor?.ocr;
      if (ocr) ocr(request.files[0]?.area.range);
      else wb.report(Error("Wait for the PDF reader to open."));
    } else select(next);
  }
  if (active)
    return (
      <Task
        wb={wb}
        request={request}
        item={active}
        back={() => {
          if (request.previous) wb.launch();
          else select(undefined);
        }}
      />
    );
  return (
    <Modal title="Actions" close={wb.dismissActions}>
      <Menu wb={wb} request={request} items={items} pick={pick} />
    </Modal>
  );
}
