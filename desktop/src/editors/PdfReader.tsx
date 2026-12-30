import {
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Minus,
  PanelLeft,
  Pin,
  Plus,
  RotateCw,
  ScanText,
  Search,
  Square,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { asError, type JobEvent, type Meta, rpc, watchPdf } from "../bridge";
import { scriptMismatch, useOcrPacks } from "../OcrLanguages";
import type { EditorProps } from "../session";
import { IconButton } from "../ui";
import PdfActions, {
  languageKey,
  languageSetting,
  type PdfAction,
  type PdfRun,
} from "./PdfActions";
import { type PageStatus, PdfPage, type Placement, Thumbnail } from "./PdfPage";
import "./pdf.css";

type SearchMatch = { page: number; count: number };
type Result = { path?: string; pages: number; recognized: number; matches: SearchMatch[] };
type Task = { id: string; title: string; progress?: JobEvent };

function pageAt(pages: Placement[], y: number) {
  let low = 0;
  let high = pages.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (pages[mid].top <= y) low = mid;
    else high = mid - 1;
  }
  return low;
}

function Thumbnails({
  meta,
  current,
  total,
  rotation,
  go,
}: {
  meta: Meta;
  current: number;
  total: number;
  rotation: number;
  go: (n: number) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [start, from] = useState(0);
  const [count, display] = useState(7);
  const row = 133;
  useLayoutEffect(() => {
    const node = container.current;
    if (!node) return;
    const update = () => display(2 + Math.ceil(node.clientHeight / row));
    update();
    const resize = new ResizeObserver(update);
    resize.observe(node);
    return () => resize.disconnect();
  }, []);
  useLayoutEffect(() => {
    const node = container.current;
    if (!node) return;
    const y = (current - 1) * row;
    if (y < node.scrollTop || y + row > node.scrollTop + node.clientHeight)
      node.scrollTop = Math.max(0, y - (node.clientHeight - row) / 2);
  }, [current]);
  return (
    <nav
      aria-label="PDF thumbnails"
      className="pdf-thumbs"
      ref={container}
      onScroll={(e) => from(Math.max(0, Math.floor(e.currentTarget.scrollTop / row) - 1))}
    >
      <div style={{ height: row * total }}>
        {Array.from({ length: Math.min(count, total - start) }, (_, i) => start + i + 1).map(
          (n) => (
            <button
              key={n}
              type="button"
              style={{ top: (n - 1) * row, height: row }}
              aria-label={`Go to page ${n}`}
              aria-current={current === n ? "page" : undefined}
              onClick={() => go(n)}
            >
              <span>
                <Thumbnail page={n} meta={meta} rotation={rotation} />
              </span>
              {n}
            </button>
          ),
        )}
      </div>
    </nav>
  );
}
function PageJump({
  current,
  total,
  go,
}: {
  current: number;
  total: number;
  go: (n: number) => void;
}) {
  const [value, edit] = useState("");
  const [focus, editing] = useState(false);
  return (
    <form
      className="rb-row pdf-jump"
      onSubmit={(e) => {
        e.preventDefault();
        go(Number(value));
        editing(false);
        e.currentTarget.querySelector("input")?.blur();
      }}
    >
      <input
        aria-label="Page number"
        type="number"
        min={1}
        max={total}
        required
        value={focus ? value : current}
        onFocus={(e) => {
          editing(true);
          edit(String(current));
          e.currentTarget.select();
        }}
        onBlur={() => editing(false)}
        onChange={(e) => edit(e.target.value)}
      />
      <span>of {total}</span>
    </form>
  );
}

export default function PdfReader({
  doc,
  active,
  ask,
  report,
  ocrLanguages,
  onOcrLanguages,
}: EditorProps) {
  const meta = doc.meta;
  const { path, revision } = meta;
  const info = meta.pdf;
  if (!info) throw Error("Missing PDF page information. Reopen the file.");
  const total = info.pages.length;
  const viewport = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [size, resize] = useState({ width: 0, height: 0 });
  const [scroll, setScroll] = useState(0);
  const [rail, toggle] = useState(true);
  const [angle, rotate] = useState(0);
  const [zoom, scale] = useState<number | null>(null);
  const [modal, show] = useState<PdfAction>();
  const [ocrRange, limitOcr] = useState<string>();
  const [ocrSearch, setOcrSearch] = useState<string>();
  const [status, indicate] = useState<PageStatus>({ message: "Reading page…" });
  const [paused, pause] = useState(false);
  const [generation, renew] = useState(0);
  const [notice, say] = useState("");
  const [task, track] = useState<Task>();
  const [find, showFind] = useState(false);
  const [query, type] = useState("");
  const [search, setSearch] = useState("");
  const [matches, hits] = useState<SearchMatch[]>([]);
  const [hit, pick] = useState(0);
  const { data: packsData } = useOcrPacks();
  const [customLanguages, setCustomLanguages] = useState(() => doc.languages || "");
  const languages = customLanguages || ocrLanguages || languageSetting();
  const watching = useRef<AbortController | null>(null);
  const activeTask = useRef(false);
  const visible = useRef<Placement[]>([]);
  const go = useCallback(
    (n: number) => {
      if (!Number.isInteger(n) || n < 1 || n > total) {
        say(`Choose a page from 1 to ${total}.`);
        return;
      }
      const top = Math.max(0, (visible.current[n - 1]?.top ?? 0) - 14);
      if (viewport.current) viewport.current.scrollTop = top;
      setScroll(viewport.current?.scrollTop ?? top);
    },
    [total],
  );
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    // WebKit may defer its first ResizeObserver callback until the window is
    // foregrounded. There is already a layout when a document is mounted.
    const measure = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      if (width && height)
        resize((before) =>
          before.width === width && before.height === height ? before : { width, height },
        );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    document.addEventListener("visibilitychange", measure);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", measure);
    };
  }, []);
  const layout = useMemo(() => {
    let top = 18;
    let max = size.width;
    const pages = info.pages.map(([w, h], i) => {
      const sideways = angle % 180 !== 0;
      const across = sideways ? h : w;
      const factor = Math.min(
        6400 / Math.max(w, h),
        zoom === null ? Math.max(size.width - 44, 90) / across : (zoom * 96) / 72,
      );
      const width = w * factor;
      const height = h * factor;
      const outerWidth = sideways ? height : width;
      const outerHeight = sideways ? width : height;
      const item = { top, width, height, outerWidth, outerHeight, page: i + 1 };
      top += outerHeight + 18;
      max = Math.max(max, outerWidth + 44);
      return item;
    });
    // Leave enough room to scroll a short final page into the active position.
    const height = Math.max(top, pages[pages.length - 1].top + size.height - 14);
    return { pages, width: max, height };
  }, [info, angle, zoom, size.width, size.height]);
  useLayoutEffect(() => {
    const old = visible.current;
    visible.current = layout.pages;
    const el = viewport.current;
    if (!el || !old.length) return;
    const i = pageAt(old, el.scrollTop + 20);
    const fraction = Math.max(0, (el.scrollTop - old[i].top) / old[i].outerHeight);
    el.scrollTop = Math.max(0, layout.pages[i].top + fraction * layout.pages[i].outerHeight);
    el.scrollLeft = Math.max(0, (layout.width - el.clientWidth) / 2);
    setScroll(el.scrollTop);
  }, [layout]);
  const first = pageAt(layout.pages, scroll + 14);
  const index = pageAt(
    layout.pages,
    scroll + Math.min(size.height * 0.28, layout.pages[first].outerHeight * 0.5, 165),
  );
  const current = index + 1;
  const last = pageAt(layout.pages, scroll + size.height);
  const currentZoom = zoom ?? (layout.pages[index].width / info.pages[index][0]) * 0.75;
  const percent = Math.round(100 * currentZoom);
  const zoomStep = useCallback(
    (by: number) => scale(Math.max(0.25, Math.min(4, Math.round((currentZoom + by) * 10) / 10))),
    [currentZoom],
  );
  useEffect(() => {
    doc.languages = languages;
    doc.setSelection({ range: String(current), detail: `Page ${current} of ${total}` });
  }, [current, total, doc, languages]);
  useEffect(() => {
    doc.editor = {
      snapshot: async () => {
        throw Error("PDF files are read-only.");
      },
      goToPage: go,
      exportPdf: () => show("export"),
      ocr: (range) => {
        limitOcr(range);
        show("ocr");
      },
    };
    return () => {
      doc.editor = null;
      watching.current?.abort();
    };
  }, [doc, go]);
  useEffect(() => {
    if (!active) return;
    function keys(e: KeyboardEvent) {
      if (document.querySelector("dialog[open]") || !viewport.current) return;
      if (!(e.ctrlKey || e.metaKey) || (e.target as HTMLElement).closest(".agent-panel")) return;
      const key = e.key.toLowerCase();
      if (key === "f") {
        e.preventDefault();
        showFind(true);
        setTimeout(() => searchInput.current?.select(), 0);
      } else if (key === "=" || key === "+") {
        e.preventDefault();
        zoomStep(0.1);
      } else if (key === "-") {
        e.preventDefault();
        zoomStep(-0.1);
      } else if (key === "0") {
        e.preventDefault();
        scale(null);
      }
    }
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [active, zoomStep]);
  useEffect(() => {
    if (find) searchInput.current?.focus();
  }, [find]);
  function updateSelection() {
    const selection = window.getSelection();
    if (
      !selection?.rangeCount ||
      !viewport.current?.contains(selection.anchorNode) ||
      !viewport.current.contains(selection.focusNode)
    )
      return;
    const range = selection.getRangeAt(0);
    const text = range.cloneContents().textContent?.trim() ?? "";
    if (!text) {
      doc.setSelection({ range: String(current), detail: `Page ${current} of ${total}` });
      return;
    }
    const element =
      range.startContainer instanceof Element
        ? range.startContainer
        : range.startContainer.parentElement;
    const page = element?.closest<HTMLElement>("[data-page]")?.dataset.page ?? String(current);
    doc.setSelection({ text, range: page, detail: `${text.length} characters selected` });
  }
  function hitAt(next: number, items = matches) {
    if (!items.length) return;
    const index = (next + items.length) % items.length;
    pick(index);
    go(items[index].page);
  }
  async function run(request: PdfRun) {
    if (activeTask.current) {
      say("Wait for the current PDF task or stop it first.");
      return;
    }
    activeTask.current = true;
    const controller = new AbortController();
    watching.current = controller;
    const title = request.search
      ? "Finding text"
      : request.mode === "pdfExport"
        ? "Exporting"
        : "Recognizing";
    track({ id: "", title });
    say("");
    try {
      const { id } = await rpc<{ id: string }>("start", { path, revision, languages, ...request });
      track({ id, title });
      const result = await watchPdf<Result>(
        id,
        (progress) => track({ id, title, progress }),
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (request.search) {
        setSearch(request.search);
        hits(result.matches);
        hitAt(0, result.matches);
        pause(false);
      } else if (result.path) {
        say(`Exported to ${result.path}`);
      } else {
        say(`Read ${result.pages} pages · ${result.recognized} with OCR`);
        renew((n) => n + 1);
        pause(false);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (asError(error).includes("Cancelled")) say("Stopped. Resume this run in Activity.");
        else report(error);
      }
    } finally {
      activeTask.current = false;
      track(undefined);
    }
  }
  function updateLanguages(codes: string) {
    setCustomLanguages(codes);
    pause(false);
    localStorage.removeItem(languageKey);
    void onOcrLanguages?.(codes).catch(report);
    if (codes !== languages) {
      hits([]);
      setSearch("");
    }
  }
  function scope(range?: string) {
    if (!range) {
      doc.pinned = undefined;
      doc.setSelection({ range: String(current), detail: `Page ${current} of ${total}` });
      return;
    }
    const area = { range, detail: `Page ${current} of ${total}` };
    doc.pinned = { area, generation: doc.generation, version: doc.version };
    doc.setSelection(area);
    ask();
  }
  const clear = async () => {
    pause(true);
    await rpc("pdfClear", { path, revision, ticket: crypto.randomUUID() });
    setSearch("");
    hits([]);
    say("Cleared cached text. Resume to read visible pages.");
  };
  const hasResult = !!search && search === query.trim();
  const changeZoom = (by: number) =>
    scale(Math.max(0.25, Math.min(4, Math.round((currentZoom + by) * 10) / 10)));
  return (
    <div className="pdf-reader">
      <div className="pdf-tools rb-row" role="toolbar" aria-label="PDF tools">
        <IconButton
          icon={PanelLeft}
          label="Page thumbnails"
          pressed={rail}
          onClick={() => toggle(!rail)}
        />
        <span className="divider" />
        <IconButton
          label="Previous page"
          icon={ChevronLeft}
          disabled={current === 1}
          onClick={() => go(current - 1)}
        />
        <PageJump current={current} total={total} go={go} />
        <IconButton
          label="Next page"
          icon={ChevronRight}
          disabled={current === total}
          onClick={() => go(current + 1)}
        />
        <span className="spacer" />
        <IconButton
          icon={Minus}
          label="Zoom out"
          disabled={currentZoom <= 0.25}
          onClick={() => changeZoom(-0.1)}
        />
        <button type="button" className="pdf-zoom" title="Actual size" onClick={() => scale(1)}>
          {percent}%
        </button>
        <IconButton
          icon={Plus}
          label="Zoom in"
          disabled={currentZoom >= 4}
          onClick={() => changeZoom(0.1)}
        />
        <IconButton
          icon={Maximize2}
          label="Fit width"
          pressed={zoom === null}
          onClick={() => scale(null)}
        />
        <IconButton
          icon={RotateCw}
          label="Rotate view"
          onClick={() => rotate((angle + 90) % 360)}
        />
        <span className="spacer" />
        <IconButton
          icon={Search}
          label="Find in PDF"
          pressed={find}
          onClick={() => showFind(!find)}
        />
        <IconButton
          icon={Pin}
          label="Choose page range"
          pressed={!!doc.pinned}
          onClick={() => show("pin")}
        />
        <button
          type="button"
          className="rb-btn pdf-ocr"
          disabled={!!task}
          onClick={() => show("ocr")}
        >
          <ScanText size={15} />
          OCR
        </button>
      </div>
      {find && (
        <form
          className="pdf-search rb-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (!query.trim() || task) return;
            if (hasResult) hitAt(hit + 1);
            else void run({ mode: "ocr", search: query.trim() });
          }}
        >
          <div className="rb-search">
            <Search size={14} />
            <input
              ref={searchInput}
              type="search"
              value={query}
              aria-label="Search PDF text"
              placeholder="Find text in all pages"
              onChange={(e) => type(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  showFind(false);
                  return;
                }
                if (e.key === "Enter" && e.shiftKey && hasResult) {
                  e.preventDefault();
                  hitAt(hit - 1);
                }
              }}
            />
          </div>
          {hasResult && (
            <span aria-live="polite">
              {matches.length ? `${hit + 1} of ${matches.length} pages` : "No matches"}
            </span>
          )}
          {hasResult && matches.length > 0 ? (
            <>
              <IconButton
                label="Previous matching page"
                icon={ChevronLeft}
                onClick={() => hitAt(hit - 1)}
              />
              <IconButton
                label="Next matching page"
                icon={ChevronRight}
                onClick={() => hitAt(hit + 1)}
              />
            </>
          ) : (
            <button type="submit" className="rb-btn" disabled={!!task || !query.trim()}>
              Find
            </button>
          )}
          <IconButton icon={X} label="Close PDF search" onClick={() => showFind(false)} />
        </form>
      )}
      <div className="pdf-content">
        {rail && (
          <Thumbnails current={current} total={total} meta={meta} rotation={angle} go={go} />
        )}
        <section
          className="pdf-viewport"
          ref={viewport}
          aria-label="PDF pages"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users scroll the PDF with Page Up and Page Down.
          tabIndex={0}
          onScroll={(e) => setScroll(e.currentTarget.scrollTop)}
          onMouseUp={updateSelection}
          onKeyUp={updateSelection}
          onCopy={(e) => {
            const selection = window.getSelection();
            const text =
              selection?.rangeCount && selection.getRangeAt(0).cloneContents().textContent?.trim();
            if (text) {
              e.preventDefault();
              e.clipboardData.setData("text/plain", text);
            }
          }}
        >
          <div style={{ height: layout.height, width: layout.width, position: "relative" }}>
            {size.width > 0 &&
              layout.pages
                .slice(Math.max(first - 1, 0), Math.min(last + 2, first + 24))
                .map((item) => (
                  <PdfPage
                    key={item.page}
                    layout={item}
                    meta={meta}
                    page={item.page}
                    rotation={angle}
                    current={item.page === current}
                    languages={languages}
                    read={
                      active &&
                      !paused &&
                      item.top + item.outerHeight > scroll &&
                      item.top < scroll + size.height
                    }
                    generation={generation}
                    onStatus={indicate}
                    query={find && hasResult ? search : ""}
                  />
                ))}
          </div>
        </section>
      </div>
      <div className="pdf-status rb-row" role="status">
        {(task || status.pending) && <span className="spinner" />}
        {task ? (
          <>
            <span>
              {task.title}… {task.progress && `${task.progress.current} of ${task.progress.total}`}
            </span>
            {task.progress && <progress max={task.progress.total} value={task.progress.current} />}
            <IconButton
              icon={Square}
              disabled={!task.id}
              label="Stop PDF job"
              onClick={() => void rpc("cancel", { id: task.id }).catch(report)}
            />
          </>
        ) : (
          <>
            <span title={status.message} className="ellipsis">
              {paused ? "Recognition paused" : status.message}
            </span>
            {status.pending && (
              <button className="link" type="button" onClick={() => pause(true)}>
                Stop
              </button>
            )}
            {paused && (
              <button
                className="link"
                type="button"
                onClick={() => {
                  pause(false);
                  say("");
                }}
              >
                Resume
              </button>
            )}
          </>
        )}
        {notice && (
          <>
            <span className="ellipsis pdf-notice" title={notice}>
              {notice}
            </span>
            <IconButton icon={X} label="Dismiss PDF message" onClick={() => say("")} />
          </>
        )}
        <span className="spacer" />
        {!task &&
          !paused &&
          !status.pending &&
          (() => {
            const mismatch = scriptMismatch(
              status.detectedScript,
              languages.split(",").filter(Boolean),
              packsData?.packs,
            );
            return mismatch ? (
              <button
                type="button"
                className="ocr-script-hint"
                onClick={() => {
                  setOcrSearch(mismatch.query);
                  show("ocr");
                }}
              >
                {mismatch.label} detected · Switch OCR
              </button>
            ) : null;
          })()}
        <button
          className="link"
          type="button"
          title="OCR languages"
          disabled={!!task}
          onClick={() => {
            setOcrSearch(undefined);
            show("ocr");
          }}
        >
          {languages.replaceAll(",", " + ")}
        </button>
      </div>
      {modal && (
        <PdfActions
          action={modal}
          active={current}
          meta={meta}
          languages={languages}
          initialSearch={ocrSearch}
          pinned={doc.pinned?.area.range}
          ocrRange={ocrRange}
          close={() => {
            limitOcr(undefined);
            setOcrSearch(undefined);
            show(undefined);
          }}
          onLanguages={updateLanguages}
          onPin={scope}
          run={run}
          report={report}
          clear={() => void clear().catch(report)}
        />
      )}
    </div>
  );
}
