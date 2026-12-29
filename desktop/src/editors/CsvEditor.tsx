import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowDownAZ,
  ArrowUpAZ,
  ChartColumn,
  Columns3,
  Database,
  Plus,
  Redo2,
  Rows3,
  Search,
  Undo2,
} from "lucide-react";
import Papa from "papaparse";
import {
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { column } from "../bridge";
import { type EditorProps, locationCell, locationEnd } from "../session";
import { IconButton } from "../ui";
import { CsvData, type Point } from "./csv";
import "./csv.css";

const ROW = 31,
  GUTTER = 52,
  WIDTH = 173,
  MIN_WIDTH = 72,
  MAX_WIDTH = 520;
type Picked = { start: Point; end: Point };
function corners(sel: Picked) {
  return {
    top: Math.min(sel.start.r, sel.end.r),
    bottom: Math.max(sel.start.r, sel.end.r),
    left: Math.min(sel.start.c, sel.end.c),
    right: Math.max(sel.start.c, sel.end.c),
  };
}
function label(sel: Picked) {
  const { top, bottom, left, right } = corners(sel);
  const first = column(left) + (top + 1);
  return top === bottom && left === right ? first : `${first}:${column(right)}${bottom + 1}`;
}
const initial = { r: 0, c: 0 };
export default function CsvEditor({ doc, report, inspect, chart }: EditorProps) {
  const table = useMemo(() => new CsvData(doc.initial, doc.change), [doc, doc.initial]);
  const [filter, setFilter] = useState("");
  const [filterCol, filterBy] = useState(-1);
  const [sel, pick] = useState<Picked>({ start: initial, end: initial });
  const [input, edit] = useState<{ value: string; cell: Point } | null>(null);
  const [widths, setWidths] = useState<Record<number, number>>({});
  const inputRef = useRef(input);
  inputRef.current = input;
  const editBaseline = useRef<number | null>(null);
  const grid = useRef<HTMLTableElement>(null);
  const dragging = useRef(false);
  const { top, bottom, left, right } = corners(sel);
  const { r, c } = sel.end;
  const filtered = filter !== "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: row data is mutated in place, each undoable edit replaces revision
  const visible = useMemo(() => {
    if (!filter) return null;
    const needle = filter.toLocaleLowerCase();
    const indices = [];
    for (let i = 1; i < table.rows.length; i++) {
      const match = (value: string) => value.toLocaleLowerCase().includes(needle);
      if (filterCol < 0 ? table.rows[i].some(match) : match(table.get(i, filterCol)))
        indices.push(i);
    }
    return indices;
  }, [table, table.revision, filter, filterCol]);
  const count = visible?.length ?? table.rows.length - 1;
  const vertical = useVirtualizer({
    count,
    getScrollElement: () => grid.current,
    estimateSize: () => ROW,
    overscan: 10,
    paddingStart: 48,
  });
  const colWidth = useCallback((i: number) => widths[i] ?? WIDTH, [widths]);
  const horizontal = useVirtualizer({
    count: table.width,
    getScrollElement: () => grid.current,
    estimateSize: colWidth,
    overscan: 3,
    horizontal: true,
    paddingStart: GUTTER,
  });
  useEffect(() => {
    if (Object.keys(widths).length) horizontal.measure();
  }, [horizontal, widths]);
  const range = label(sel);
  const types = table.revision.types;
  const type = (i: number) => {
    if (!types.has(i)) types.set(i, table.type(i));
    return types.get(i);
  };
  const beginEdit = useCallback(
    (cell: Point, value: string, dirtyNow = false) => {
      editBaseline.current = !doc.dirty && doc.version === doc.written ? doc.written : null;
      const next = { cell, value };
      inputRef.current = next;
      edit(next);
      if (dirtyNow) doc.change();
    },
    [doc],
  );
  const commit = useCallback(() => {
    const cur = inputRef.current;
    if (!cur) return;
    inputRef.current = null;
    const baseline = editBaseline.current;
    editBaseline.current = null;
    const prev = table.get(cur.cell.r, cur.cell.c);
    if (cur.value !== prev) table.set(cur.cell, [[cur.value]]);
    else if (baseline !== null) doc.revertUnflushed(baseline);
    edit(null);
  }, [doc, table]);
  const startResize = useCallback(
    (col: number, e: ReactPointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const originX = e.clientX;
      const originWidth = colWidth(col);
      const move = (ev: PointerEvent) => {
        const next = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, originWidth + (ev.clientX - originX)));
        setWidths((prev) => (prev[col] === next ? prev : { ...prev, [col]: next }));
      };
      const done = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", done);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", done);
    },
    [colWidth],
  );
  const autoFit = useCallback(
    (col: number) => {
      let chars = Math.max(table.get(0, col).length + 4, 6);
      const limit = Math.min(table.rows.length, 250);
      for (let i = 1; i < limit; i++) {
        const len = table.get(i, col).length;
        if (len > chars) chars = len;
      }
      const next = Math.max(84, Math.min(MAX_WIDTH, Math.round(chars * 7.8 + 30)));
      setWidths((prev) => ({ ...prev, [col]: next }));
    },
    [table],
  );
  useEffect(() => {
    doc.editor = {
      commit,
      snapshot: async () => table.snapshot(inputRef.current),
      reveal: (hit) => {
        setFilter("");
        const { row, col } = locationCell(hit);
        const end = locationEnd(hit);
        if (end.row >= table.rows.length || end.col >= table.width)
          throw Error("This range is outside the table.");
        pick({ start: { r: row, c: col }, end: { r: end.row, c: end.col } });
        requestAnimationFrame(() => {
          if (row > 0) vertical.scrollToIndex(row - 1, { align: "center" });
          else vertical.scrollToOffset(0);
          horizontal.scrollToIndex(col, { align: "center" });
          grid.current?.focus({ preventScroll: true });
        });
      },
    };
    return () => {
      doc.editor = null;
    };
  }, [doc, table, commit, vertical, horizontal]);
  useEffect(() => {
    const end = () => {
      dragging.current = false;
    };
    window.addEventListener("pointerup", end);
    return () => window.removeEventListener("pointerup", end);
  }, []);
  useEffect(() => {
    doc.setSelection({
      range,
      detail: `${range} · ${count.toLocaleString()} rows · ${table.width} columns`,
    });
  }, [doc, range, count, table.width]);
  useEffect(() => {
    if (bottom >= table.rows.length || right >= table.width) pick({ start: initial, end: initial });
  }, [bottom, right, table.width, table.rows.length]);
  useEffect(() => {
    if (visible && r > 0 && !visible.includes(r)) {
      const fallback = visible[0] ?? 0;
      pick({ start: { r: fallback, c }, end: { r: fallback, c } });
    }
  }, [visible, r, c]);
  function select(cell: Point, extend = false, scroll = false) {
    if (inputRef.current) commit();
    const next = {
      r: Math.max(0, Math.min(table.rows.length - 1, cell.r)),
      c: Math.max(0, Math.min(table.width - 1, cell.c)),
    };
    pick((s) => ({ start: extend && !filtered ? s.start : next, end: next }));
    grid.current?.focus({ preventScroll: true });
    if (scroll) {
      if (next.r > 0)
        vertical.scrollToIndex(visible?.indexOf(next.r) ?? next.r - 1, { align: "auto" });
      else vertical.scrollToOffset(0);
      horizontal.scrollToIndex(next.c, { align: "auto" });
    }
  }
  function jump(dr: number, dc: number, extend = false) {
    const row = visible && dr ? (visible[visible.indexOf(r) + dr] ?? (dr < 0 ? 0 : r)) : r + dr;
    select({ r: row, c: c + dc }, extend, true);
  }
  function paste(str: string) {
    const rows = Papa.parse<string[]>(str.replace(/\r?\n$/, ""), { delimiter: "\t" }).data;
    if (!rows.length) return;
    if (filtered && rows.length > 1) {
      report("Clear the filter before pasting multiple rows.");
      return;
    }
    try {
      table.set({ r: top, c: left }, rows);
      pick({
        start: { r: top, c: left },
        end: {
          r: top + rows.length - 1,
          c: rows.reduce((max, row) => Math.max(max, left + row.length - 1), left),
        },
      });
    } catch (e) {
      report(e);
    }
  }
  function keys(e: KeyboardEvent<HTMLTableElement>) {
    if (input) return;
    if (e.metaKey || e.ctrlKey) {
      const k = e.key.toLowerCase();
      if (k === "z") {
        e.preventDefault();
        if (e.shiftKey) table.redo();
        else table.undo();
      } else if (k === "y" && !e.shiftKey) {
        e.preventDefault();
        table.redo();
      } else if (k === "a" && !filtered) {
        e.preventDefault();
        pick({ start: initial, end: { r: table.rows.length - 1, c: table.width - 1 } });
      }
      return;
    }
    const key = e.key;
    if (key === "Enter" || key === "F2") beginEdit(sel.end, table.get(r, c));
    else if (key === "ArrowDown") jump(1, 0, e.shiftKey);
    else if (key === "ArrowUp") jump(-1, 0, e.shiftKey);
    else if (key === "ArrowRight" || (key === "Tab" && !e.shiftKey)) jump(0, 1, e.shiftKey);
    else if (key === "ArrowLeft" || key === "Tab") jump(0, -1, key !== "Tab" && e.shiftKey);
    else if (key === "Delete" || key === "Backspace") {
      table.set(
        { r: top, c: left },
        Array.from({ length: bottom - top + 1 }, () => Array(right - left + 1).fill("")),
      );
    } else if (key.length === 1 && !e.altKey) {
      beginEdit(sel.end, key, true);
    } else return;
    e.preventDefault();
  }
  function renderCell(row: number, col: number, x: number) {
    const header = row === 0,
      here = row === r && col === c;
    const editing = input?.cell.r === row && input.cell.c === col;
    const value = table.get(row, col);
    const within = row >= top && row <= bottom && col >= left && col <= right;
    const Cell = header ? "th" : "td";
    const width = colWidth(col);
    return (
      <Cell
        key={col}
        id={["csv", doc.id, row, col].join("-")}
        role={header ? "columnheader" : "gridcell"}
        aria-colindex={col + 2}
        aria-selected={within}
        aria-label={column(col) + (row + 1)}
        title={value}
        style={{ left: x, width }}
        className={`csv-cell ${here ? "here" : ""} ${type(col) === "Number" ? "number" : ""}`}
        onPointerDown={(e) => {
          if (editing) return;
          e.preventDefault();
          select({ r: row, c: col }, e.shiftKey);
          dragging.current = true;
        }}
        onPointerEnter={() => {
          if (dragging.current && !filtered) pick((s) => ({ ...s, end: { r: row, c: col } }));
        }}
        onDoubleClick={() => beginEdit({ r: row, c: col }, value)}
      >
        {editing ? (
          <textarea
            aria-label="Edit cell"
            ref={(el) => {
              if (el && document.activeElement !== el) el.focus();
            }}
            value={input.value}
            onChange={(e) => {
              const next = { ...input, value: e.target.value };
              inputRef.current = next;
              edit(next);
              doc.change();
            }}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") {
                e.preventDefault();
                const current = input;
                const baseline = editBaseline.current;
                inputRef.current = null;
                editBaseline.current = null;
                edit(null);
                if (current.value !== table.get(current.cell.r, current.cell.c)) {
                  if (baseline === null || !doc.revertUnflushed(baseline)) doc.change();
                } else if (baseline !== null) {
                  doc.revertUnflushed(baseline);
                }
                requestAnimationFrame(() => grid.current?.focus());
              }
              if ((e.key === "Enter" && !e.altKey && !e.shiftKey) || e.key === "Tab") {
                e.preventDefault();
                jump(e.key === "Enter" ? 1 : 0, e.key === "Tab" ? (e.shiftKey ? -1 : 1) : 0);
              }
            }}
          />
        ) : header ? (
          <>
            <span className="csv-label">
              {column(col)} <span>{type(col)}</span>
            </span>
            <span className="ellipsis">{value || "Untitled"}</span>
            <div
              className="csv-resize"
              aria-hidden="true"
              title="Drag to resize · Double-click to fit"
              onPointerDown={(e) => startResize(col, e)}
              onDoubleClick={(e) => {
                e.stopPropagation();
                autoFit(col);
              }}
            />
          </>
        ) : (
          <span className="ellipsis">{value}</span>
        )}
      </Cell>
    );
  }
  function add(type: "row" | "column") {
    try {
      if (type === "row") table.addRow();
      else table.addColumn();
      setFilter("");
      const next =
        type === "row" ? { r: table.rows.length - 1, c: 0 } : { r: 0, c: table.width - 1 };
      requestAnimationFrame(() => select(next, false, true));
    } catch (e) {
      report(e);
    }
  }
  return (
    <>
      <div className="rb-tools" role="toolbar" aria-label="CSV tools">
        <IconButton
          icon={Undo2}
          label="Undo"
          disabled={!table.canUndo}
          onClick={() => table.undo()}
        />
        <IconButton
          icon={Redo2}
          label="Redo"
          disabled={!table.canRedo}
          onClick={() => table.redo()}
        />
        <span className="divider" />
        <button type="button" className="rb-btn" onClick={() => add("row")}>
          <Plus size={13} />
          Row
        </button>
        <button type="button" className="rb-btn" onClick={() => add("column")}>
          <Plus size={13} />
          Column
        </button>
        <IconButton
          icon={Rows3}
          label="Remove selected row"
          disabled={r === 0 || (!!visible && !visible.includes(r))}
          onClick={() => table.removeRow(r)}
        />
        <IconButton
          icon={Columns3}
          label="Remove selected column"
          disabled={table.width <= 1}
          onClick={() => {
            table.removeColumn(c);
            filterBy(-1);
          }}
        />
        <span className="divider" />
        <IconButton
          icon={ArrowDownAZ}
          label={`Sort ${column(c)} ascending`}
          disabled={filtered}
          onClick={() => table.sort(c, false)}
        />
        <IconButton
          icon={ArrowUpAZ}
          label={`Sort ${column(c)} descending`}
          disabled={filtered}
          onClick={() => table.sort(c, true)}
        />
        <div className="spacer" />
        <select
          className="csv-filter"
          aria-label="Filter by column"
          value={filterCol}
          onChange={(e) => filterBy(Number(e.target.value))}
        >
          <option value={-1}>All columns</option>
          {Array.from({ length: table.width }, (_, i) => (
            <option key={i} value={i}>
              {column(i)} · {table.get(0, i)}
            </option>
          ))}
        </select>
        <label className="rb-search csv-search">
          <Search size={14} />
          <input
            type="search"
            aria-label="Filter rows"
            placeholder="Filter rows"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              pick({ start: initial, end: initial });
              vertical.scrollToOffset(0);
            }}
          />
        </label>
        {inspect && (
          <button type="button" className="rb-btn" onClick={inspect}>
            <Database size={13} />
            SQL
          </button>
        )}
        {chart && (
          <button type="button" className="rb-btn" onClick={chart} title="Create chart">
            <ChartColumn size={13} />
            Chart
          </button>
        )}
      </div>
      <div className="csv-bar">
        <span>{range}</span>
        <span className="ellipsis">{table.get(r, c)}</span>
        <small>
          {{ ",": "Comma", ";": "Semicolon", "\t": "Tab", "|": "Pipe" }[table.delimiter]} · UTF-8
        </small>
      </div>
      <table
        className="csv-grid"
        ref={grid}
        tabIndex={0}
        // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: virtual spreadsheet grid uses an active descendant and arrow navigation
        role="grid"
        aria-label="CSV data"
        aria-activedescendant={["csv", doc.id, r, c].join("-")}
        aria-colcount={table.width + 1}
        aria-rowcount={count + 1}
        onKeyDown={keys}
        onPaste={(event) => {
          if (!input) {
            event.preventDefault();
            paste(event.clipboardData.getData("text/plain"));
          }
        }}
        onCopy={(event) => {
          if (input) return;
          event.preventDefault();
          const subset = table.rows.slice(top, bottom + 1).map((row) => row.slice(left, right + 1));
          event.clipboardData.setData(
            "text/plain",
            Papa.unparse(subset, { delimiter: "\t", newline: "\n" }),
          );
        }}
      >
        <tbody
          style={{
            width: horizontal.getTotalSize(),
            height: vertical.getTotalSize(),
            position: "relative",
          }}
        >
          <tr className="csv-head" aria-rowindex={1}>
            <th className="csv-index" scope="row">
              1
            </th>
            {horizontal.getVirtualItems().map((col) => renderCell(0, col.index, col.start))}
          </tr>
          {vertical.getVirtualItems().map((row) => {
            const index = visible?.[row.index] ?? row.index + 1;
            return (
              <tr
                key={index}
                aria-rowindex={row.index + 2}
                className="csv-row"
                style={{ top: row.start }}
              >
                <th className="csv-index" scope="row">
                  {index + 1}
                </th>
                {horizontal.getVirtualItems().map((col) => renderCell(index, col.index, col.start))}
              </tr>
            );
          })}
        </tbody>
        {!count && (
          <tfoot>
            <tr>
              <td className="no-rows">
                {filter ? "No rows match this filter." : "Add a row to start entering data."}
              </td>
            </tr>
          </tfoot>
        )}
      </table>
    </>
  );
}
