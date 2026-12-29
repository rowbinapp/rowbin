import {
  ArrowUpRight,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  FileSearch,
  Search as SearchIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Kind } from "../bridge";
import { FileIcon, IconButton, kinds, Loader, Modal, names } from "../ui";
import { type Evidence, type Hit, type Passage, type ProjectSpace, useProjectData } from "./model";

export function Types({ value, change }: { value: string; change: (s: string) => void }) {
  return (
    <select aria-label="File type" value={value} onChange={(e) => change(e.target.value)}>
      <option value="">All types</option>
      {(["pdf", "parquet", ...kinds] as Kind[]).map((k) => (
        <option key={k} value={k}>
          {names[k]}
        </option>
      ))}
    </select>
  );
}
const count = 40;
export function Search({ hub, project }: { hub: ProjectSpace; project?: string }) {
  const [query, write] = useState("");
  const [kind, setKind] = useState("");
  const [scope, choose] = useState(project ?? "");
  const [pos, focus] = useState(0);
  const [offset, move] = useState(0);
  const queryInput = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const isLink = /^rowbin:/i.test(query.trim());
  const visit = () => {
    hub.close();
    void hub.wb.navigateLink(query.trim());
  };
  const { data, error } = useProjectData<{ items: Hit[] }>(
    query.trim() && !isLink ? "search" : "",
    {
      project: scope || undefined,
      query: query.trim(),
      kind: kind || undefined,
      limit: count,
      offset,
    },
    0,
    140,
  );
  const hits = data?.items ?? [];
  useEffect(() => {
    queryInput.current?.focus();
  }, []);
  useEffect(() => {
    list.current?.children[pos]?.scrollIntoView({ block: "nearest" });
  }, [pos]);
  function clear() {
    move(0);
    focus(0);
  }
  function open(hit: Hit) {
    if (!hit.part) void hub.wb.run(() => hub.openFile(hit.path, hit.revision));
    else hub.showEvidence(hit.project, hit);
  }
  return (
    <Modal title="Search documents" close={hub.close} wide>
      <div className="project-form project-search">
        <label className="rb-search">
          <SearchIcon size={17} />
          <input
            ref={queryInput}
            type="search"
            aria-label="Search documents"
            value={query}
            placeholder="Search documents and cells, or paste a Rowbin link…"
            onChange={(e) => {
              write(e.target.value);
              clear();
            }}
            onKeyDown={(e) => {
              if (isLink) {
                if (e.key === "Enter") {
                  e.preventDefault();
                  visit();
                }
                return;
              }
              if (!hits.length) return;
              if (e.key === "Enter" && hits[pos]) {
                e.preventDefault();
                open(hits[pos]);
              }
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                focus(Math.min(hits.length - 1, Math.max(0, pos + (e.key === "ArrowUp" ? -1 : 1))));
              }
            }}
          />
        </label>
        {isLink ? (
          <div className="project-hits">
            <button type="button" className="highlight" aria-label="Open in Rowbin" onClick={visit}>
              <ArrowUpRight size={17} />
              <span>
                <strong>Open in Rowbin</strong>
                <small>Look up this link in your local workspace</small>
              </span>
              <kbd>↵</kbd>
            </button>
          </div>
        ) : (
          <>
            <div className="rb-row">
              <select
                aria-label="Search scope"
                value={scope}
                onChange={(e) => {
                  choose(e.target.value);
                  clear();
                }}
              >
                <option value="">All projects</option>
                {hub.list.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <Types
                value={kind}
                change={(v) => {
                  setKind(v);
                  clear();
                }}
              />
              <div className="spacer" />
              {(offset > 0 || hits.length === count) && (
                <>
                  <span className="muted">
                    {offset + 1} – {offset + hits.length}
                  </span>
                  <IconButton
                    label="Previous search results"
                    icon={ChevronLeft}
                    disabled={!offset}
                    onClick={() => {
                      focus(0);
                      move(offset - count);
                    }}
                  />
                  <IconButton
                    label="Next search results"
                    icon={ChevronRight}
                    disabled={hits.length < count}
                    onClick={() => {
                      focus(0);
                      move(offset + count);
                    }}
                  />
                </>
              )}
            </div>
            {error ? (
              <p role="alert" className="form-error">
                {error}
              </p>
            ) : query.trim() && !data ? (
              <Loader message="Searching locally…" />
            ) : hits.length ? (
              <div className="project-hits" ref={list}>
                {hits.map((hit, i) => (
                  <button
                    key={[hit.file, hit.part, hit.sheet].join("/")}
                    type="button"
                    onClick={() => open(hit)}
                    className={pos === i ? "highlight" : ""}
                  >
                    <FileIcon kind={hit.kind} size={17} />
                    <span>
                      <strong>{hit.name}</strong>
                      <small>
                        {hit.projectName} · {hit.location}
                        {hit.cell ? ` · ${hit.cell}` : ""}
                        {hit.method === "ocr" ? " · OCR" : ""}
                      </small>
                      {hit.part > 0 && <span className="excerpt">{hit.quote}</span>}
                    </span>
                    <ArrowUpRight size={15} />
                  </button>
                ))}
              </div>
            ) : (
              <div className="project-empty">
                <FileSearch size={27} />
                <h3>{query.trim() ? "No matches" : "Search your local index"}</h3>
                <p>
                  {query.trim()
                    ? "Try a different phrase or file type."
                    : "Use quotes for an exact phrase. Scanned pages are included."}
                </p>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
function findQuoteRange(body: string, literal: string): [number, number] | null {
  const exact = body.indexOf(literal);
  if (exact >= 0) return [exact, exact + literal.length];
  const target = literal.split(/\s+/).filter(Boolean).join(" ");
  if (!target) return null;
  let norm = "";
  const map: number[] = [];
  let inSpace = false;
  for (let i = 0; i < body.length; i++) {
    if (/\s/.test(body[i])) {
      if (norm.length && !inSpace) {
        norm += " ";
        map.push(i);
        inSpace = true;
      }
    } else {
      norm += body[i];
      map.push(i);
      inSpace = false;
    }
  }
  const at = norm.indexOf(target);
  if (at < 0) return null;
  const start = map[at];
  const last = map[at + target.length - 1];
  return start !== undefined && last !== undefined ? [start, last + 1] : null;
}
function Highlight({ body, quote }: { body: string; quote: string }) {
  const ref = useRef<HTMLElement>(null);
  const literal = quote
    .split(/\s*…\s*/)
    .sort((a, b) => b.length - a.length)[0]
    ?.trim();
  const range = literal ? findQuoteRange(body, literal) : null;
  const start = range ? range[0] : -1;
  useEffect(() => {
    if (start >= 0) ref.current?.scrollIntoView({ block: "center" });
  }, [start]);
  if (!range) return <>{body}</>;
  const [from, to] = range;
  return (
    <>
      {body.slice(0, from)}
      <mark ref={ref}>{body.slice(from, to)}</mark>
      {body.slice(to)}
    </>
  );
}
export function EvidencePane({
  hub,
  project,
  hit,
}: {
  hub: ProjectSpace;
  project: string;
  hit: Evidence;
}) {
  const { data, error } = useProjectData<Passage>("passage", {
    project,
    file: hit.file,
    part: hit.part,
    sheet: hit.sheet,
    revision: hit.revision,
  });
  const [opened, busy] = useState(false);
  return (
    <div className="evidence-pane">
      <div className="rb-row evidence-caption">
        <BookOpen size={14} />
        Source evidence
      </div>
      {error ? (
        <div className="unverified">
          <strong>Earlier revision</strong>
          <p>{hit.location}</p>
          <blockquote>{hit.quote}</blockquote>
          <p>{error}</p>
        </div>
      ) : data ? (
        <>
          <div className="rb-row evidence-name">
            <FileIcon kind={data.kind} />
            <strong className="ellipsis" title={data.path}>
              {data.name}
            </strong>
          </div>
          <div className="rb-row evidence-meta">
            {data.location}
            {hit.cell ? ` · ${hit.cell}` : ""}
            <span className="spacer" />
            <span className="source-method">
              {hit.method === "lookup" ? "Key match" : data.method === "ocr" ? "OCR" : data.method}
              {data.confidence != null && ` · ${Math.round(data.confidence)}%`}
            </span>
          </div>
          <pre className="source-passage">
            <Highlight body={data.body} quote={hit.quote} />
          </pre>
          <div className="rb-row">
            <span className="muted">
              Revision <code>{data.revision.slice(0, 9)}</code>
            </span>
            <span className="spacer" />
            <button
              className="rb-btn"
              type="button"
              disabled={opened}
              onClick={() => {
                busy(true);
                void hub.wb
                  .run(() => hub.openFile(data.path, data.revision, hit))
                  .finally(() => busy(false));
              }}
            >
              Open source <ArrowUpRight size={14} />
            </button>
          </div>
        </>
      ) : (
        <Loader message="Locating source…" />
      )}
    </div>
  );
}
export function SourceDialog({ hub }: { hub: ProjectSpace }) {
  if (!hub.evidence) return null;
  return (
    <Modal title="Source preview" close={hub.closeEvidence} wide>
      <EvidencePane hub={hub} {...hub.evidence} />
    </Modal>
  );
}
