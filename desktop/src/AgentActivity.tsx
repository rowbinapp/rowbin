import {
  AlertCircle,
  ArrowLeft,
  Ban,
  ChartColumn,
  ChevronRight,
  CircleCheck,
  Clock3,
  Files,
  Inbox,
  Plug,
  Activity as Pulse,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { running, Turn } from "./Activity";
import { connectionStatus } from "./agentClients";
import { basename, clientName, type JobSummary, rpc } from "./bridge";
import type { List, Share } from "./Connections";
import { origin, plural, type Summary } from "./files/changes";
import { Review } from "./Results";
import { ToolRequest } from "./ToolRequest";
import { IconButton, Loader } from "./ui";
import type { ActivityFeed } from "./useActivityFeed";
import type { Workbench } from "./workbench";

function when(ms: number) {
  const time = new Date(ms);
  return time.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}
function JobRow({ job, wb }: { job: JobSummary; wb: Workbench }) {
  const from = job.client ? clientName(job.client) : job.external ? "MCP" : job.provider;
  const place =
    job.projectName ||
    wb.projects.list.find((p) => p.id === job.project)?.name ||
    (job.path && basename(job.path));
  const op = job.shareTool?.replaceAll("_", " ");
  const text = op
    ? op[0].toUpperCase() + op.slice(1)
    : job.prompt ||
      (
        {
          version_restore: "Restore locally",
          replace_original: "Replace original",
          ocr: "Recognize text",
          pdfRead: "Read PDF",
          pdfExport: "Export PDF",
        } as Record<string, string>
      )[job.mode] ||
      job.mode;
  return (
    <button
      type="button"
      className="job-item"
      data-status={job.status}
      onClick={() => wb.openActivity(job.id)}
    >
      {job.status === "running" ? (
        <span className="spinner" />
      ) : job.status === "waiting" ? (
        <Inbox size={16} />
      ) : job.status === "completed" ? (
        <CircleCheck size={16} className="job-ok" />
      ) : job.status === "failed" || job.status === "error" ? (
        <AlertCircle size={16} className="job-fail" />
      ) : job.status === "cancelled" || job.status === "stopped" ? (
        <Ban size={16} className="job-stop" />
      ) : (
        <Clock3 size={16} />
      )}
      <div>
        <div className="ellipsis" title={text}>
          {text}
        </div>
        <small>
          {[from, place, job.status === "waiting" ? "Needs review" : job.status]
            .filter(Boolean)
            .join(" · ")}
        </small>
        <time>{when(job.created)}</time>
      </div>
      <ChevronRight size={14} />
    </button>
  );
}

function BatchEntry({ wb, set }: { wb: Workbench; set: Summary }) {
  const review = set.status === "pending";
  return (
    <button
      type="button"
      className="job-item"
      data-status={review ? "waiting" : set.status}
      aria-label={`${review ? "Review" : "View"} change set ${set.title}`}
      onClick={() => wb.fileTools.show({ type: "changeset", id: set.id })}
    >
      <Files size={16} />
      <div>
        <div className="ellipsis" title={set.title}>
          {set.title}
        </div>
        <small>
          {origin(set.source)} · {review ? plural(set.counts.total, "change") : set.status}
          {review && set.counts.conflicts > 0
            ? ` · ${plural(set.counts.conflicts, "conflict")}`
            : ""}
        </small>
        <time>{when(set.created)}</time>
      </div>
      <ChevronRight size={14} />
    </button>
  );
}
function Pending({ wb, jobs, sets }: { wb: Workbench; jobs: JobSummary[]; sets: Summary[] }) {
  return (
    <>
      {sets
        .filter((s) => s.status === "pending")
        .map((set) => (
          <BatchEntry wb={wb} key={set.id} set={set} />
        ))}
      {jobs
        .filter((j) => j.status === "waiting")
        .map((j) => (
          <JobRow wb={wb} key={j.id} job={j} />
        ))}
      {wb.drafts.map((item) => (
        <button
          type="button"
          key={item.id}
          className="job-item"
          aria-label={`Review chart ${item.title}`}
          onClick={() => wb.openChart({ id: item.id })}
        >
          <ChartColumn size={16} />
          <div>
            <div className="ellipsis">{item.title}</div>
            <small>
              {item.parent ? "Review chart update" : "Review chart"} · {item.sourceName}
            </small>
          </div>
          <ChevronRight size={15} />
        </button>
      ))}
      {wb.pending.map((item) => (
        <Review key={item.id} wb={wb} item={item} />
      ))}
    </>
  );
}

export function ReviewQueue({ wb, feed }: { wb: Workbench; feed?: ActivityFeed }) {
  if (!feed) return <Loader message="Checking requests…" />;
  const { jobs } = feed;
  return (
    <section className="review-queue">
      <h3>File edits and job approvals</h3>
      <Pending wb={wb} jobs={jobs} sets={feed.sets} />
    </section>
  );
}
function Feed({ wb, feed }: { wb: Workbench; feed?: ActivityFeed }) {
  if (!feed) return <Loader message="Loading activity…" />;
  const { jobs, calls, sets } = feed;
  const active = jobs.filter((j) => j.status === "running");
  const applying = sets.filter((s) => s.status === "applying");
  const items = [
    ...jobs.filter((j) => !running(j)),
    ...calls,
    ...sets.filter((s) => s.status !== "pending" && s.status !== "applying"),
  ].sort((a, b) => b.created - a.created);
  return (
    <>
      {wb.drafts.length > 0 ||
      wb.pending.length > 0 ||
      sets.some((s) => s.status === "pending") ||
      jobs.some((j) => j.status === "waiting") ||
      wb.projects.count > 0 ? (
        <section>
          <h3>Needs review</h3>
          <Pending jobs={jobs} wb={wb} sets={sets} />
          {wb.projects.count > 0 && (
            <button type="button" className="job-item" onClick={wb.projects.inbox}>
              <Inbox size={16} />
              <div>
                Project updates<small>{wb.projects.count} in Review inbox</small>
              </div>
              <ChevronRight size={14} />
            </button>
          )}
        </section>
      ) : null}
      {(active.length > 0 || applying.length > 0) && (
        <section>
          <h3>Running</h3>
          {applying.map((set) => (
            <BatchEntry wb={wb} key={set.id} set={set} />
          ))}
          {active.map((j) => (
            <JobRow key={j.id} wb={wb} job={j} />
          ))}
        </section>
      )}
      <section>
        <h3>History</h3>
        {!items.length && (
          <div className="activity-empty">
            <Pulse size={23} />
            <strong>No completed activity yet</strong>
            <p>Requests from the editor, CLI and MCP clients will appear here.</p>
            <button className="link" type="button" onClick={() => wb.configure("access")}>
              Connect MCP client
            </button>
          </div>
        )}
        {items.slice(0, feed.limit).map((item) =>
          "counts" in item ? (
            <BatchEntry key={item.id} wb={wb} set={item} />
          ) : "seq" in item ? (
            <details className="mcp-call" key={`mcp-${item.seq}`}>
              <summary>
                <Plug size={16} />
                <span>
                  <strong>rowbin_{item.tool}</strong>
                  <small>
                    {[
                      clientName(item.client),
                      item.path &&
                        (wb.projects.list.find((p) => p.id === item.path)?.name ||
                          basename(item.path)),
                      item.result,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </small>
                  <time>{when(item.created)}</time>
                </span>
                <ChevronRight size={14} />
              </summary>
              {item.path && (
                <p>{wb.projects.list.find((p) => p.id === item.path)?.name ?? item.path}</p>
              )}
              <p>
                {item.result === "completed" && <CircleCheck size={14} />} Immediate MCP call ·{" "}
                {item.result}
              </p>
            </details>
          ) : (
            <JobRow key={item.id} job={item} wb={wb} />
          ),
        )}
        {items.length > feed.limit && (
          <button type="button" className="rb-btn earlier-activity" onClick={feed.more}>
            Show earlier activity
          </button>
        )}
      </section>
    </>
  );
}

function AgentConnections({ wb }: { wb: Workbench }) {
  const [shares, update] = useState<Share[]>([]);
  const editing =
    wb.preferences === "access" ||
    wb.setupStep === "agents" ||
    wb.fileTools.dialog?.type === "setup" ||
    wb.projects.modal?.type === "create";
  useEffect(() => {
    if (editing) return;
    let active = true;
    void rpc<List>("shareList")
      .then((list) => {
        if (active) update(list.items);
      })
      .catch(() => {
        if (active) update([]);
      });
    return () => {
      active = false;
    };
  }, [editing]);
  if (!shares.length) return null;
  return (
    <details className="activity-connections">
      <summary>Agent connections ({shares.length})</summary>
      {shares.map((s) => (
        <button
          key={s.id}
          type="button"
          className="rb-row"
          onClick={() => wb.configure("access")}
          title={s.root}
        >
          <span className="ellipsis">
            {clientName(s.client)} · {basename(s.root)}
          </span>
          <span className="spacer" />
          {connectionStatus(s, wb.verifiedShares)}
        </button>
      ))}
    </details>
  );
}
export default function AgentActivity({ wb, feed }: { wb: Workbench; feed?: ActivityFeed }) {
  const id = wb.jobId;
  return (
    <>
      <div
        className="resize-rail"
        onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerMove={(e) => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
          wb.width = Math.min(640, Math.max(300, window.innerWidth - e.clientX));
          wb.notify();
        }}
        onPointerUp={() => localStorage.setItem("width", String(wb.width))}
      />
      <div className="rb-row agent-heading">
        <Pulse size={16} />
        <h2>Agent Activity</h2>
        <div className="spacer" />
        <IconButton icon={X} label="Close activity" onClick={wb.toggleActivity} />
      </div>
      <div className="activity" key={id || String(wb.toolForm)}>
        {id || wb.toolForm ? (
          <button type="button" className="link rb-row" onClick={() => wb.openActivity()}>
            <ArrowLeft size={14} />
            All activity
          </button>
        ) : (
          <div className="rb-row agent-options">
            <button type="button" className="rb-btn" onClick={wb.openTools}>
              <Wrench size={14} />
              Run a tool
            </button>
            <button type="button" className="link" onClick={() => wb.configure("access")}>
              MCP access
            </button>
          </div>
        )}
        {id ? (
          <Turn key={id} wb={wb} id={id} />
        ) : wb.toolForm ? (
          <ToolRequest wb={wb} close={() => wb.openActivity()} show={(id) => wb.openActivity(id)} />
        ) : (
          <>
            <AgentConnections wb={wb} />
            <Feed wb={wb} feed={feed} />
          </>
        )}
      </div>
    </>
  );
}
