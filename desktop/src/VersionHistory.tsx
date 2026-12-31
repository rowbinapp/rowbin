import {
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  History,
  Pin,
  PinOff,
  RotateCcw,
} from "lucide-react";
import { useEffect, useState } from "react";
import { asError, rpc, type Version, type VersionDiff, type VersionList } from "./bridge";
import { InlineDiff } from "./diff";
import type { Session } from "./session";
import { formatBytes, IconButton, Loader, Modal } from "./ui";
import type { Workbench } from "./workbench";
import "./versions.css";

const pageSize = 50;
const timestamp = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});
const labels: Record<string, string> = {
  agent: "Agent changes",
  restore: "Restored version",
  original: "Original on disk",
  manual: "Manual save",
};
function label(v: Version) {
  return labels[v.origin] || v.description;
}
function Value({ text }: { text: string | null }) {
  if (text === null) return <em>Absent</em>;
  if (text === "") return <em>Empty</em>;
  return <>{text}</>;
}

function Changes({ diff, goto }: { diff: VersionDiff; goto: (n: number) => void }) {
  const { total, offset, changes } = diff;
  if (!total)
    return (
      <div className="version-empty">
        <Check size={20} />
        {diff.identical
          ? "These versions are identical."
          : "No visible content changes. Formatting or file details may differ."}
      </div>
    );
  return (
    <>
      <div className="version-table" key={offset}>
        <table aria-label="Version changes">
          <thead>
            <tr>
              <th>Location</th>
              <th>Before</th>
              <th>After</th>
            </tr>
          </thead>
          <tbody>
            {changes.map((row, index) => (
              <tr key={index}>
                <th scope="row">
                  {row.at}
                  {row.clipped && <small>Excerpt</small>}
                </th>
                <td data-present={row.before !== null}>
                  {row.before !== null && row.after !== null ? (
                    <span className="diff-text">
                      <InlineDiff before={row.before} after={row.after} side="before" />
                    </span>
                  ) : (
                    <Value text={row.before} />
                  )}
                </td>
                <td data-present={row.after !== null}>
                  {row.before !== null && row.after !== null ? (
                    <span className="diff-text">
                      <InlineDiff before={row.before} after={row.after} side="after" />
                    </span>
                  ) : (
                    <Value text={row.after} />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="rb-row version-count">
        <span>
          {total.toLocaleString()} {total === 1 ? "change" : "changes"}
        </span>
        {total > pageSize && (
          <>
            <div className="spacer" />
            <IconButton
              icon={ChevronLeft}
              label="Previous changes"
              disabled={!offset}
              onClick={() => goto(Math.max(0, offset - pageSize))}
            />
            {offset + 1}–{offset + changes.length}
            <IconButton
              icon={ChevronRight}
              label="Next changes"
              disabled={offset + changes.length >= total}
              onClick={() => goto(offset + pageSize)}
            />
          </>
        )}
      </div>
    </>
  );
}

function Comparison({
  doc,
  from,
  versions,
  revision,
  target,
  compare,
}: {
  doc: Session;
  from: Version;
  versions: Version[];
  revision: string;
  target: string;
  compare: (next: string) => void;
}) {
  const [offset, goto] = useState(0);
  const [diff, update] = useState<VersionDiff>();
  const [error, fail] = useState("");
  const to = versions.some((v) => v.id === target && v.id !== from.id) ? target : "current";
  const path = doc.path;
  useEffect(() => {
    let active = true;
    update(undefined);
    fail("");
    rpc<VersionDiff>("versionDiff", { path, from: from.id, to, offset, limit: pageSize, revision })
      .then((value) => {
        if (active) update(value);
      })
      .catch((e) => {
        if (active) fail(asError(e));
      });
    return () => {
      active = false;
    };
  }, [path, revision, from.id, to, offset]);
  return (
    <section className="version-comparison" aria-label="Compare versions">
      <div className="rb-row version-from">
        <div>
          <strong>{label(from)}</strong>
          <small>
            {timestamp.format(from.created)} · {formatBytes(from.size)}
          </small>
        </div>
        <ArrowRight size={16} aria-hidden="true" />
        <select
          aria-label="Compare with"
          value={to}
          onChange={(e) => {
            goto(0);
            compare(e.target.value);
          }}
        >
          <option value="current">Working copy</option>
          {versions
            .filter((v) => v.id !== from.id)
            .map((v) => (
              <option key={v.id} value={v.id}>
                {label(v)} · {timestamp.format(v.created)}
              </option>
            ))}
        </select>
      </div>
      <div className="version-description">{from.description}</div>
      {error ? (
        <p role="alert" className="form-error">
          {error}
        </p>
      ) : diff ? (
        <Changes diff={diff} goto={goto} />
      ) : (
        <Loader message="Comparing versions…" />
      )}
    </section>
  );
}

export default function VersionHistory({ wb, doc }: { wb: Workbench; doc: Session }) {
  const [history, update] = useState<VersionList>();
  const [selected, select] = useState("");
  const [target, compare] = useState("current");
  const [busy, working] = useState(false);
  const [error, fail] = useState("");
  const { path, revision, localVersion } = doc.meta;
  useEffect(() => {
    let active = true;
    async function load() {
      await doc.settle();
      const list = await rpc<VersionList>("versions", { path });
      if (active && doc.meta.revision === revision && doc.meta.localVersion === localVersion)
        update(list);
    }
    load().catch((e) => {
      if (active) fail(asError(e));
    });
    return () => {
      active = false;
    };
  }, [doc, path, revision, localVersion]);
  const versions = history?.versions ?? [];
  const from =
    versions.find((v) => v.id === selected) ??
    versions.find((v) => v.revision !== revision) ??
    versions[0];
  const activeTarget =
    target === "current" || (versions.some((v) => v.id === target) && target !== from?.id)
      ? target
      : "current";
  async function perform(action: () => Promise<void>) {
    working(true);
    fail("");
    try {
      await action();
    } catch (e) {
      fail(asError(e));
    } finally {
      working(false);
    }
  }
  async function pin(v: Version) {
    await rpc("versionPin", { path, version: v.id, pinned: !v.pinned });
    update(await rpc<VersionList>("versions", { path }));
  }
  const close = () => {
    if (!busy) wb.showHistory();
  };
  return (
    <Modal title="Version history" close={close} wide>
      <div className="rb-row version-title">
        <History size={15} aria-hidden="true" />
        <strong className="ellipsis" title={path}>
          {doc.meta.name}
        </strong>
        <div className="spacer" />
        {history && (
          <span>
            {formatBytes(history.usedBytes)} of {history.limitBytes / 1e9} GB across all files
          </span>
        )}
      </div>
      {history && from ? (
        <>
          <div className="versions">
            <div className="version-list">
              {versions.map((v) => (
                <div key={v.id} className="rb-row version-item" data-selected={v.id === from.id}>
                  <button
                    type="button"
                    title={new Date(v.created).toLocaleString()}
                    aria-pressed={v.id === from.id}
                    onClick={() => select(v.id)}
                  >
                    <strong>{label(v)}</strong>
                    <small>{timestamp.format(v.created)}</small>
                    {v.id === history.active && (
                      <small className="version-active">Active local version</small>
                    )}
                  </button>
                  <IconButton
                    label={v.pinned ? "Unpin version" : "Pin version"}
                    icon={v.pinned ? PinOff : Pin}
                    pressed={v.pinned}
                    disabled={busy}
                    onClick={() => perform(() => pin(v))}
                  />
                </div>
              ))}
            </div>
            <Comparison
              doc={doc}
              from={from}
              revision={revision}
              versions={versions}
              target={activeTarget}
              compare={compare}
              key={from.id}
            />
          </div>
          <p className="version-policy">
            Each save keeps up to {history.limit} recent versions per file within the shared storage
            limit. Change this in Settings → Features. Pin a version to keep it. Restoring preserves
            your current work and leaves the original unchanged.
          </p>
        </>
      ) : history ? (
        <div className="version-empty">
          Save changes or accept an edit to start this file’s history.
        </div>
      ) : (
        !error && <Loader message="Loading versions…" />
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <div className="modal-actions">
        <button className="rb-btn" type="button" onClick={close} disabled={busy}>
          Close
        </button>
        {from && (
          <button
            type="button"
            className="rb-btn primary"
            disabled={busy || (from.id === localVersion && from.revision === revision)}
            onClick={() => perform(() => wb.restore(doc, from.id))}
          >
            <RotateCcw size={14} />
            Restore as new version
          </button>
        )}
      </div>
    </Modal>
  );
}
