import { Link2, Pin, RotateCw, Square } from "lucide-react";
import { useEffect, useState } from "react";
import { repeat, repeatable } from "./actionScope";
import {
  basename,
  clientName,
  type EnrichedRow,
  type Job,
  type JobEvent,
  type JobSummary,
  rpc,
  type VersionDiff,
} from "./bridge";
import { amount } from "./Calculation";
import { Markdown } from "./Markdown";
import { ChartView, DataTable, Result, Review } from "./Results";
import "./activity.css";
import { formatBytes, IconButton } from "./ui";
import type { Workbench } from "./workbench";
import { showsAction } from "./workspaceFeatures";

export const running = (job: { status: string }) => ["waiting", "running"].includes(job.status);

const versionActions: Record<string, string> = {
  version_restore: "Restore locally",
  replace_original: "Replace original",
};
function useJob(wb: Workbench, id: string, refresh: number) {
  const [job, update] = useState<Job>();
  useEffect(() => {
    let stopped = false;
    let cursor = 0;
    let history: JobEvent[] = [];
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await rpc<Job>("job", { id, after: cursor });
        if (stopped) return;
        cursor = next.events.at(-1)?.cursor ?? cursor;
        if (
          next.events.some((e) => ["proposal", "approval", "decision"].includes(e.type)) ||
          !running(next)
        ) {
          await wb.inbox();
          if (next.request.project && !running(next)) await wb.projects.refresh(true);
        }
        if (stopped) return;
        if (
          next.status === "completed" &&
          (versionActions[next.request.mode] || next.request.mode === "shareAction")
        ) {
          const tab = wb.tabs.find((t) => t.path === next.request.path);
          if (tab) await tab.refresh().catch(wb.report);
          await wb.setup().catch(wb.report);
          if (stopped) return;
        }
        if (next.events.length) history = history.concat(next.events);
        update({ ...next, events: history });
        if (next.more || running(next))
          timer = setTimeout(poll, next.more ? 1 : next.status === "waiting" ? 700 : 320);
      } catch (e) {
        if (!stopped) {
          wb.report(e);
          timer = setTimeout(poll, 3000);
        }
      }
    }
    if (refresh >= 0) void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [id, refresh, wb]);
  return job;
}
function EnrichmentPreview({ detail, wb }: { detail: Record<string, unknown>; wb: Workbench }) {
  const filename = String(detail.path);
  const fields = Array.isArray(detail.fields) ? detail.fields.map(String) : [];
  const provider =
    wb.settings?.providers.find((p) => p.id === detail.provider)?.label || detail.provider;
  const rows = Number(detail.rows);
  return (
    <>
      <strong>Review enrichment</strong>
      <p title={filename}>
        {[basename(filename), detail.sheet, detail.range].filter(Boolean).join(" · ")}
      </p>
      <dl className="enrich-summary">
        {!!detail.origin && (
          <>
            <dt>MCP folder</dt>
            <dd>{String(detail.origin)}</dd>
          </>
        )}
        <dt>Rows</dt>
        <dd>
          {rows.toLocaleString()} {detail.selectionId ? "selected by SQL" : "with data"}
        </dd>
        {Array.isArray(detail.rowNumbers) && (
          <>
            <dt>Row numbers</dt>
            <dd>
              {detail.rowNumbers.join(", ")}
              {rows > detail.rowNumbers.length && "…"}
            </dd>
          </>
        )}
        <dt>New fields</dt>
        <dd>{fields.join(", ")}</dd>
        <dt>Provider</dt>
        <dd>{[provider, detail.model].filter(Boolean).join(" · ")}</dd>
        {!!detail.guidance && (
          <>
            <dt>Instructions</dt>
            <dd>{String(detail.guidance)}</dd>
          </>
        )}
      </dl>
      {Boolean(detail.sql) && (
        <details>
          <summary>Selection SQL</summary>
          <pre>{String(detail.sql)}</pre>
        </details>
      )}
      <p>Each row can use multiple provider requests. Review the proposed values before saving.</p>
    </>
  );
}
function RowSources({ rows, fields }: { rows: EnrichedRow[]; fields?: string[] }) {
  const columns = fields ?? [];
  return (
    <details className="row-sources">
      <summary>
        Row sources · {rows.length.toLocaleString()} {rows.length === 1 ? "row" : "rows"}
      </summary>
      <p className="muted">
        References are supplied by the provider.
        {rows.some((row) => row.omittedSources) &&
          " Some references were omitted because they could not be traced to the row or tool output."}
      </p>
      <DataTable
        columns={["Row", ...columns, "Sources"]}
        rows={rows.map((row) => [
          row.row,
          ...columns.map((field) => row.values?.[field] ?? null),
          Array.isArray(row.sources) ? row.sources.map(String).join(", ") : "",
        ])}
      />
    </details>
  );
}
function VersionPreview({ detail }: { detail: Record<string, unknown> }) {
  const restore = detail.mode === "version_restore";
  const diff = detail.preview as VersionDiff;
  return (
    <>
      <strong>{restore ? "Restore a local version?" : "Replace the original file?"}</strong>
      <p>{String(detail.path)}</p>
      <p>
        {restore
          ? "The MCP client requests a restore. Rowbin will keep your work and leave the original unchanged."
          : "The MCP client requests a disk write. This will replace the original with the working copy and keep the previous file in history."}
      </p>
      {diff.total > 0 ? (
        <>
          <p>
            Showing {diff.changes.length} of {diff.total.toLocaleString()}{" "}
            {diff.total === 1 ? "change" : "changes"}
          </p>
          <DataTable
            columns={["Location", "Before", "After"]}
            rows={diff.changes.map((c) => [c.at, c.before ?? "—", c.after ?? "—"])}
          />
        </>
      ) : (
        <p>
          {diff.identical ? "Content is identical." : "Only formatting or file details differ."}
        </p>
      )}
      <details>
        <summary>Request details</summary>
        <pre>
          {JSON.stringify(
            { folder: detail.origin, version: detail.version, revision: detail.revision },
            null,
            2,
          )}
        </pre>
      </details>
    </>
  );
}
function ProjectApproval({ detail }: { detail: Record<string, unknown> }) {
  const fields = Array.isArray(detail.fields)
    ? detail.fields.map((f) => (typeof f === "string" ? f : String(f.label))).join(", ")
    : "Suggest from the request";
  return (
    <div className="project-approval">
      <strong>
        {String(detail.kind)} · {String(detail.name)}
      </strong>
      <p>{String(detail.description ?? detail.prompt)}</p>
      <dl>
        {!!detail.origin && (
          <>
            <dt>Requested from</dt>
            <dd>{String(detail.origin)}</dd>
          </>
        )}
        {!!detail.prompt && !!detail.description && (
          <>
            <dt>Request</dt>
            <dd>{String(detail.prompt)}</dd>
          </>
        )}
        <dt>Provider</dt>
        <dd>{[detail.provider, detail.model].filter(Boolean).join(" · ")}</dd>
        <dt>Fields</dt>
        <dd>{fields}</dd>
        <dt>Scope</dt>
        <dd>
          {String(detail.documents)} of {String(detail.total)}{" "}
          {detail.total === 1 ? "document" : "documents"}
        </dd>
        <dt>Work</dt>
        <dd>
          {String(detail.requests)} provider {detail.requests === 1 ? "request" : "requests"}
        </dd>
        {!!detail.enrich && (
          <>
            <dt>Context</dt>
            <dd>Also includes reviewed values</dd>
          </>
        )}
      </dl>
      {!!detail.selectionSql && (
        <details open>
          <summary>Selection query</summary>
          <pre className="source-passage">{String(detail.selectionSql)}</pre>
        </details>
      )}
      {Array.isArray(detail.files) && (
        <details>
          <summary>
            Documents
            {Number(detail.documents) > detail.files.length
              ? ` · first ${detail.files.length}`
              : ""}
          </summary>
          {detail.files.map((file, i) => (
            <p key={i}>{String(file)}</p>
          ))}
        </details>
      )}
    </div>
  );
}
function Approval({ wb, job, event }: { wb: Workbench; job: Job; event: JobEvent }) {
  const [busy, setBusy] = useState(false);
  const preview =
    typeof event.action === "object" && event.action.kind === "Enrichment"
      ? event.action
      : undefined;
  const project =
    typeof event.action === "object" && event.action.project ? event.action : undefined;
  const version =
    typeof event.action === "object" && event.action.kind === "Version request"
      ? event.action
      : undefined;
  async function decide(allow: boolean) {
    setBusy(true);
    try {
      if (allow && (version || preview)) {
        const path = (version ?? preview)?.path;
        await wb.tabs.find((t) => t.path === path)?.settle();
      }
      await rpc("approve", { id: job.id, approval: event.id, allow });
      await wb.inbox();
    } catch (e) {
      setBusy(false);
      wb.report(e);
    }
  }
  return (
    <div className="approval">
      {project ? (
        <ProjectApproval detail={project} />
      ) : preview ? (
        <EnrichmentPreview detail={preview} wb={wb} />
      ) : version ? (
        <VersionPreview detail={version} />
      ) : (
        <>
          <strong>Approval required</strong>
          <p>
            Review the exact request before allowing it to run.{" "}
            {"provider" in job.request && job.request.provider
              ? "Tool results can be shared with the selected provider."
              : "This runs with your local permissions."}
          </p>
          <pre>{JSON.stringify(event.action, null, 2)}</pre>
        </>
      )}
      <div className="rb-row">
        <button className="rb-btn" type="button" disabled={busy} onClick={() => decide(false)}>
          Deny
        </button>
        <button
          className="rb-btn primary"
          type="button"
          disabled={busy}
          onClick={() => decide(true)}
        >
          {project
            ? project.kind === "Preview extraction"
              ? "Create preview"
              : "Approve run"
            : preview
              ? "Run enrichment"
              : (versionActions[job.request.mode] ?? "Allow once")}
        </button>
      </div>
    </div>
  );
}

function PdfResult({ wb, job }: { wb: Workbench; job: Job }) {
  const { request, result } = job;
  if (!result) return null;
  if (request.mode === "pdfExport")
    return (
      <div className="pdf-summary">
        <strong>{result.path ? "Exported a copy" : "Prepared an MCP download"}</strong>
        <p>
          {result.format} · {formatBytes(result.size ?? 0)}
        </p>
        {result.path && (
          <button
            type="button"
            className="link"
            onClick={() => {
              if (result.path) void wb.open([result.path]);
            }}
          >
            Open {basename(result.path)}
          </button>
        )}
      </div>
    );
  if (request.mode === "pdfRead") {
    if (result.columns) return <Result wb={wb} result={result} />;
    return (
      <div className="pdf-summary">
        <strong>Page excerpts · {result.sections?.length ?? 0}</strong>
        {result.sections?.map((s) => (
          <details key={s.index}>
            <summary>
              Page {s.index} · {s.method}
            </summary>
            <pre>
              {s.text}
              {s.truncated && "…"}
            </pre>
          </details>
        ))}
      </div>
    );
  }
  return (
    <div className="pdf-summary">
      <strong>
        {result.pages} {result.pages === 1 ? "page" : "pages"} read · {result.recognized} with OCR
      </strong>
      <p>
        {result.words?.toLocaleString()} words · {result.blank} blank ·{" "}
        {result.languages?.replaceAll("+", " + ")}
      </p>
      {request.search && (
        <p>
          “{request.search}” on {result.matches?.length ?? 0} pages
        </p>
      )}
    </div>
  );
}

// A past thread is navigation only. Repeating an action always starts fresh.
function Related({ wb, job }: { wb: Workbench; job: Job }) {
  const [items, set] = useState<JobSummary[]>([]);
  const { id, thread, request } = job;
  const { project, path } = request;
  useEffect(() => {
    let active = true;
    void rpc<JobSummary[]>("jobs", { thread }).then(
      (list) => {
        if (active)
          set(
            list
              .filter(
                (row) =>
                  row.id !== id &&
                  (row.project ?? "") === (project ?? "") &&
                  (row.path ?? "") === (path ?? ""),
              )
              .reverse(),
          );
      },
      (e) => {
        if (active) wb.report(e);
      },
    );
    return () => {
      active = false;
    };
  }, [id, thread, project, path, wb]);
  if (!items.length) return null;
  return (
    <details className="related-requests">
      <summary>Related requests</summary>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          className="link"
          onClick={() => wb.openActivity(item.id)}
        >
          {item.prompt || item.mode}
        </button>
      ))}
    </details>
  );
}

export function Turn({ wb, id }: { wb: Workbench; id: string }) {
  const [refresh, reload] = useState(0);
  const job = useJob(wb, id, refresh);
  const done = job && !running(job) && !job.more;
  if (!job) return <span className="spinner" />;
  const { request: req, events } = job;
  const pdf = ["ocr", "pdfRead", "pdfExport"].includes(req.mode);
  const external = req.mode === "command" || req.mode === "tool";
  const result = external && job.status === "completed" ? undefined : job.result;
  const pending =
    result?.plan &&
    result.planPending !== false &&
    (req.project !== wb.projects.current?.id ||
      wb.projects.current?.pending.some((item) => item.id === result.plan));
  const latest = events.findLastIndex((e) => e.type === "started");
  const current = events.slice(Math.max(latest, 0));
  const progress = current.findLast((e) => e.type === "progress");
  const tools = events.filter((e) => e.type === "tool");
  const last = current.findLastIndex((e) => e.type === "toolResult");
  const delta = current
    .slice(last + 1)
    .filter((e) => e.type === "delta")
    .map((e) => e.text)
    .join("");
  const approval = current.findLast((e) => e.type === "approval");
  const pins = (req.sources ?? []).flatMap((source, index) => {
    if (source.kind !== "pdf" || !source.range) return [];
    const [start, end = start] = source.range.split(":").map(Number);
    const pages = start === end ? `Page ${start}` : `Pages ${start}–${end}`;
    const label = source.selection ? `Selection on page ${start}` : pages;
    return [{ index: index + 1, name: basename(source.path), start, end, label }];
  });
  function pageAction(index: number, page: number) {
    const source = req.sources?.[index - 1];
    if (source?.kind !== "pdf" || !Number.isSafeInteger(page) || page < 1) return;
    const pin = pins.find((item) => item.index === index);
    if (pin && (page < pin.start || page > pin.end)) return;
    const doc = wb.tabs.find((d) => d.path === source.path);
    if (doc?.meta.kind !== "pdf" || source.revision !== doc.meta.revision) {
      return () => wb.report(Error("Open the matching PDF revision to follow this reference."));
    }
    if (page > (doc.meta.pdf?.pages.length ?? 0)) return;
    return () => {
      wb.select(doc);
      doc.editor?.goToPage?.(page);
    };
  }
  function chartPending(proposalId?: string, index = 1) {
    const source = req.sources?.[index - 1];
    if (
      !wb.features.charts ||
      !source ||
      !proposalId ||
      !wb.pending.some((p) => p.id === proposalId)
    )
      return null;
    return (
      <button
        type="button"
        className="rb-btn"
        onClick={() => wb.openChart({ source: { ...source, proposalId } })}
      >
        Create chart with proposed columns
      </button>
    );
  }
  const prompt =
    req.prompt ||
    req.fields
      ?.map((f) => (typeof f === "string" ? f : (f as { label: string }).label))
      .join(", ") ||
    req.shareTool?.replaceAll("_", " ") ||
    req.projectName ||
    req.name ||
    (req.server && [req.server, req.tool].filter(Boolean).join(" · ")) ||
    versionActions[req.mode] ||
    req.mode;
  return (
    <article className="turn">
      <div className="request">{prompt}</div>
      <div className="turn-label">
        <IconButton
          label="Copy activity link"
          icon={Link2}
          onClick={() =>
            void wb.copyLink({ kind: job.status === "waiting" ? "review" : "activity", id })
          }
        />
        {[
          req.client ? clientName(req.client) : req.origin ? "MCP" : undefined,
          req.shareTool && `rowbin_${req.shareTool}`,
          req.projectName || wb.projects.list.find((p) => p.id === req.project)?.name,
          req.provider,
          req.model,
          req.path && pins[0]?.index !== 1 && basename(req.path),
        ]
          .filter(Boolean)
          .join(" · ")}
        {pins.map((pin) => (
          <button
            key={pin.index}
            type="button"
            className="link turn-page"
            title={`Go to pinned page ${pin.start} in ${pin.name}`}
            onClick={pageAction(pin.index, pin.start)}
          >
            <Pin size={12} aria-hidden="true" />
            <span>
              {pin.name} · {pin.label}
            </span>
          </button>
        ))}
      </div>
      {!!req.sources?.length && (
        <details className="tool-events">
          <summary>
            {req.sources.length} {req.sources.length === 1 ? "source" : "sources"}
          </summary>
          {req.sources.map((s) => (
            <div key={s.path} className="activity-source">
              <strong title={s.path}>{basename(s.path)}</strong>
              <span>
                {[
                  s.sheet,
                  s.range,
                  s.selection && `${Array.from(s.selection).length} characters`,
                  s.languages,
                ]
                  .filter(Boolean)
                  .join(" · ") || "Entire file"}
              </span>
            </div>
          ))}
        </details>
      )}
      {tools.length > 0 && (
        <details className="tool-events">
          <summary>
            {tools.length} tool {tools.length === 1 ? "step" : "steps"}
          </summary>
          {events.map((e) => {
            if (e.type === "tool")
              return (
                <div key={e.cursor}>
                  <strong>
                    {e.action === "query" || e.action === "rowbin_query"
                      ? "SQL query"
                      : e.action === "rowbin_enrich"
                        ? "Enrich table"
                        : String(e.action)}
                  </strong>
                  {e.sql && <pre>{e.sql}</pre>}
                </div>
              );
            if (e.type === "toolResult") return <pre key={e.cursor}>{e.summary}</pre>;
            return null;
          })}
        </details>
      )}
      {running(job) && (
        <>
          <div className="rb-row job-progress">
            <span className="spinner" />
            {job.status === "waiting"
              ? "Waiting for review"
              : progress
                ? `${progress.current} of ${progress.total} ${progress.unit === "document" ? "documents" : progress.unit === "page" ? "pages" : "rows"}`
                : "Working…"}
            <div className="spacer" />
            <IconButton
              label="Stop job"
              icon={Square}
              onClick={() => wb.run(() => rpc("cancel", { id }))}
            />
          </div>
          {progress && <progress value={progress.current} max={progress.total} />}
          {job.status === "waiting" && approval && (
            <Approval key={approval.id} wb={wb} job={job} event={approval} />
          )}
          {delta && !/^\s*(\{|```json)/.test(delta) && <div className="stream">{delta}</div>}
        </>
      )}
      {req.mode === "shareAction" && job.status === "completed" && (
        <div className="mcp-result">
          <strong>Completed</strong>
          <details>
            <summary>Tool result</summary>
            <pre>{JSON.stringify(job.result, null, 2)}</pre>
          </details>
        </div>
      )}
      {external &&
        job.status === "completed" &&
        (typeof result?.stdout === "string" || typeof result?.stderr === "string" ? (
          <div className="mcp-result">
            {result.stdout ? <pre>{result.stdout}</pre> : null}
            {result.stderr ? (
              <details open={!result.stdout}>
                <summary>Standard error</summary>
                <pre>{result.stderr}</pre>
              </details>
            ) : null}
            {!result.stdout && !result.stderr && <p className="muted">Completed with no output.</p>}
          </div>
        ) : (
          <pre>{JSON.stringify(job.result, null, 2)}</pre>
        ))}
      {result?.calculationWarnings?.map((warning, i) => (
        <p className="calc-alert" key={i}>
          {warning}
        </p>
      ))}
      {result?.answer && <Markdown text={result.answer} pageAction={pageAction} />}
      {result?.calculations?.map((report, i) => (
        <details key={i} open className="calculation">
          <summary>
            {[
              report.sourceName,
              report.category,
              report.series ?? report.measure ?? "Count",
              amount(report.value, report.currency),
            ]
              .filter(Boolean)
              .join(" · ")}
          </summary>
          <small>
            {report.items.length} of {report.counts.included} contributions · {report.counts.review}{" "}
            need review
          </small>
          {report.items.map((r, j) => (
            <div className="rb-row" key={j}>
              <span>
                {r.name} {r.cell ?? r.evidence?.cell}
              </span>
              <div className="spacer" />
              <strong>{amount(r.value, r.currency)}</strong>
            </div>
          ))}
        </details>
      ))}
      {req.project && result?.plan && pending && (
        <button
          type="button"
          className="rb-btn primary"
          onClick={() => wb.projects.showPlan(req.project ?? "", result.plan ?? "")}
        >
          Review suggestion
        </button>
      )}
      {req.project && result?.plan && !pending && (
        <small className="muted">Suggestion handled</small>
      )}
      {req.project && result?.processed !== undefined && (
        <button
          type="button"
          className="rb-btn primary"
          onClick={() => wb.projects.go(req.project ?? "", "review")}
        >
          Review values
        </button>
      )}
      {!!result?.skipped?.length && (
        <details>
          <summary>{result.skipped.length} skipped documents</summary>
          {result.skipped.map((file, i) => (
            <p key={i}>
              {file.name} · {file.reason}
            </p>
          ))}
        </details>
      )}
      {!!result?.citations?.length && (
        <div className="project-citations">
          {result.citations.map((hit, i) => (
            <button
              type="button"
              className="link"
              key={i}
              onClick={() =>
                hit.part
                  ? wb.projects.showEvidence(hit.project, hit)
                  : wb.run(async () => {
                      await wb.projects.navigate(hit.project, "documents");
                      wb.projects.open({ type: "record", file: hit.file });
                    })
              }
            >
              {hit.name} · {hit.location}
            </button>
          ))}
        </div>
      )}
      {result?.chart && (
        <>
          <p className="muted">Provider preview · unverified values</p>
          <ChartView chart={result.chart} />
        </>
      )}
      {result?.evidence?.map((r, i) => (
        <Result
          key={i}
          wb={wb}
          result={r}
          source={
            req.project
              ? {
                  project: req.project,
                  view: req.view,
                  projectVersion: req.projectVersion,
                  epoch: req.epoch,
                }
              : req.sources?.length
                ? { sources: req.sources }
                : undefined
          }
        />
      ))}
      {wb.features.charts && req.mode === "chartSuggest" && result?.spec && result.source && (
        <button
          className="rb-btn"
          type="button"
          onClick={() => {
            if (result.source) wb.openChart({ source: result.source, spec: result.spec });
          }}
        >
          Preview chart suggestion
        </button>
      )}
      {req.mode === "enrich" && !result?.columns && !!result?.rows?.length && (
        <>
          <RowSources fields={result.fields} rows={result.rows} />
          {chartPending(result.proposalId, result.sourceIndex)}
        </>
      )}
      {result?.enrichments?.map((run) => (
        <div key={run.proposalId}>
          <RowSources fields={run.fields} rows={run.rows} />
          {chartPending(run.proposalId, run.sourceIndex)}
        </div>
      ))}
      {result &&
        req.mode !== "shareAction" &&
        req.mode !== "chartSuggest" &&
        !result.answer &&
        !result.error &&
        (pdf ? (
          <PdfResult wb={wb} job={job} />
        ) : versionActions[req.mode] ? (
          <div className="pdf-summary">
            <strong>
              {req.mode === "version_restore"
                ? "Restored as a local version"
                : "Replaced the original file"}
            </strong>
            <button type="button" className="link" onClick={() => wb.open([req.path])}>
              Open {basename(req.path)}
            </button>
          </div>
        ) : (
          <pre>{JSON.stringify(result, null, 2)}</pre>
        ))}
      {wb.pending
        .filter((item) => item.job === job.id)
        .map((item) => (
          <Review key={item.id} wb={wb} item={item} />
        ))}
      {done && ["cancelled", "failed", "interrupted"].includes(job.status) && (
        <div className="job-error">
          <p>{result?.error || job.status}</p>
          {(req.mode.startsWith("project") ||
            ["ask", "enrich", "ocr", "pdfRead", "pdfExport"].includes(req.mode)) && (
            <button
              type="button"
              className="rb-btn"
              onClick={() =>
                wb.run(async () => {
                  await rpc("resume", { id });
                  reload((n) => n + 1);
                })
              }
            >
              <RotateCw size={14} />
              Resume
            </button>
          )}
        </div>
      )}
      {done && (req.mode === "ask" || req.mode === "projectChat") && <Related wb={wb} job={job} />}
      {done && repeatable(req) && showsAction(wb.features, req.intent, !!req.project) && (
        <button
          type="button"
          className="rb-btn repeat-action"
          onClick={() => wb.run(() => repeat(wb, req))}
        >
          <RotateCw size={14} />
          Repeat or refine
        </button>
      )}
    </article>
  );
}
