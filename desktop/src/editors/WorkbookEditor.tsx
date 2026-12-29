import {
  defineXlsxPlugin,
  type XlsxAsyncEditorApi,
  XlsxEditor,
  type XlsxPluginSelection,
} from "@betteroffice/xlsx-react";
import {
  ArrowDownAZ,
  ChartColumn,
  Database,
  Filter,
  PanelTop,
  Plus,
  RefreshCw,
  Table2,
} from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { asError, column } from "../bridge";
import { type EditorProps, type Location, locationCell, locationEnd } from "../session";
import { IconButton, Modal } from "../ui";
import "./office.css";

type Action = "Sort" | "Filter" | "Freeze panes" | "Table" | "Add sheet";
type Step = Parameters<XlsxAsyncEditorApi["applyEdits"]>[0]["steps"][number];
function address(sel: XlsxPluginSelection) {
  if (!sel?.cells) return "A1";
  const { range, focus, anchor } = sel.cells;
  const first =
    column(range?.left ?? Math.min(anchor.col, focus.col)) +
    ((range?.top ?? Math.min(anchor.row, focus.row)) + 1);
  const last =
    column(range?.right ?? Math.max(anchor.col, focus.col)) +
    ((range?.bottom ?? Math.max(anchor.row, focus.row)) + 1);
  return first === last ? first : `${first}:${last}`;
}
function target(sheetId: string, a1: string) {
  return { sheetId, range: { kind: "a1" as const, a1: a1.trim().toUpperCase() } };
}
function check(ok: { ok: boolean; failure?: { message: string } }) {
  if (!ok.ok) throw Error(ok.failure?.message ?? "The workbook could not accept these changes.");
}
export default function WorkbookEditor({ doc, save, report, chart, inspect }: EditorProps) {
  const api = useRef<XlsxAsyncEditorApi | null>(null);
  const selected = useRef<XlsxPluginSelection>(null);
  const jump = useRef<((hit: Location) => Promise<void>) | null>(null);
  const names = useRef(new Map<string, string>());
  const [hydrated, ready] = useState(false);
  const [loadError, setLoadError] = useState("");
  const handleError = useCallback(
    (e: unknown) => {
      setLoadError(asError(e));
      report(e);
    },
    [report],
  );
  const [dialog, setDialog] = useState<Action>();
  const refresh = useCallback(() => {
    const s = selected.current;
    if (!s) return;
    const sheet = names.current.get(s.sheetId);
    const range = address(s);
    doc.setSelection({ sheet, range, detail: [sheet, range].filter(Boolean).join(" · ") });
  }, [doc]);
  const syncRef = useRef<() => void>(() => {});
  const plugins = useMemo(
    () => [
      defineXlsxPlugin({
        id: "rowbin.selection",
        createState: () => null,
        initialize(ctx) {
          jump.current = (hit) =>
            ctx.run(async (active) => {
              const sheetId = Array.from(names.current).find(([, name]) => name === hit.sheet)?.[0];
              if (!sheetId) throw Error("That worksheet is unavailable.");
              const pos = locationCell(hit);
              const ok = await active.navigation.selectCells(
                { sheetId, selection: { anchor: pos, focus: locationEnd(hit) } },
                { expectVersion: active.snapshot.version, focus: true },
              );
              if (!ok.ok) report(Error("Could not select the source cell."));
            });
          selected.current = ctx.snapshot.selection;
          refresh();
        },
        onEvent(ctx, event) {
          if (event.type === "selection-change" || event.type === "selection-settle") {
            const prevSheet = selected.current?.sheetId;
            selected.current = ctx.snapshot.selection;
            if (
              selected.current &&
              (!names.current.has(selected.current.sheetId) ||
                prevSheet !== selected.current.sheetId)
            ) {
              syncRef.current();
            }
            refresh();
          } else if (event.type === "document-change" || event.type === "load") {
            syncRef.current();
          }
        },
      }),
    ],
    [refresh, report],
  );
  const sync = useCallback(
    async (engine: XlsxAsyncEditorApi) => {
      const snapshot = await engine.readCells({ ranges: [] });
      if (!snapshot.ok) throw Error("Couldn’t read the workbook’s sheet list.");
      if (api.current !== engine) return;
      names.current = new Map(snapshot.sheets.map((s) => [s.sheetId, s.name]));
      if (!selected.current && snapshot.sheets.length)
        selected.current = {
          cells: null,
          sheetId: snapshot.sheets[0].sheetId,
          sheetIndex: 0,
          chartId: null,
        };
      refresh();
    },
    [refresh],
  );
  syncRef.current = () => {
    if (api.current) void sync(api.current).catch(() => {});
  };
  const onReady = useCallback(
    (engine: XlsxAsyncEditorApi) => {
      api.current = engine;
      doc.editor = {
        snapshot: async () => {
          const { bytes, warnings } = await engine.save({ warnings: true });
          if (warnings.length)
            throw Error(warnings.map((w) => `${w.part} · ${w.message}`).join("\n"));
          return bytes;
        },
        reveal: async (hit) => {
          await sync(engine);
          if (!jump.current) throw Error("The workbook is still loading.");
          await jump.current(hit);
        },
      };
      void sync(engine)
        .then(() => {
          if (api.current === engine) ready(true);
        })
        .catch(handleError);
      return () => {
        api.current = null;
        doc.editor = null;
      };
    },
    [sync, doc, handleError],
  );
  return (
    <>
      <div className="rb-tools workbook-tools" role="toolbar" aria-label="Workbook tools">
        <span className="sheet-name">{doc.selection.sheet || "Workbook"}</span>
        <span className="divider" />
        {chart && (
          <button type="button" className="rb-btn" disabled={!hydrated} onClick={chart}>
            <ChartColumn size={14} />
            Chart
          </button>
        )}
        {(
          [
            ["Sort", ArrowDownAZ],
            ["Filter", Filter],
            ["Freeze panes", PanelTop],
            ["Table", Table2],
            ["Add sheet", Plus],
          ] as const
        ).map(([name, Icon]) => (
          <button
            type="button"
            key={name}
            className="rb-btn"
            disabled={!hydrated}
            onClick={() => setDialog(name)}
          >
            <Icon size={14} />
            {name}
          </button>
        ))}
        <div className="spacer" />
        <IconButton
          label="Recalculate formulas"
          icon={RefreshCw}
          disabled={!hydrated}
          onClick={() => {
            void api.current?.recalculate().catch(report);
          }}
        />
        {inspect && (
          <button type="button" className="rb-btn" disabled={!hydrated} onClick={inspect}>
            <Database size={14} />
            SQL
          </button>
        )}
      </div>
      <div
        className="office-frame workbook-frame"
        aria-busy={!hydrated && !loadError}
        inert={!hydrated}
        data-message={!hydrated ? loadError || "Opening workbook…" : undefined}
      >
        <XlsxEditor
          showSheetHeaders
          file={doc.initial}
          fileName={doc.meta.name}
          onReady={onReady}
          onDocumentChange={doc.change}
          downloadOnSave={false}
          onSaveRequest={() => {
            save();
            return false;
          }}
          onError={handleError}
          onPluginError={report}
          plugins={plugins}
        />
      </div>
      {dialog && api.current && selected.current && (
        <WorkbookAction
          name={dialog}
          sheetId={selected.current.sheetId}
          sheet={doc.selection.sheet}
          initial={doc.selection.range || "A1"}
          api={api.current}
          done={() => {
            setDialog(undefined);
            if (api.current) void sync(api.current).catch(report);
          }}
        />
      )}
    </>
  );
}

function WorkbookAction({
  name,
  sheetId,
  sheet,
  api,
  initial,
  done,
}: {
  name: Action;
  sheetId: string;
  sheet?: string;
  api: XlsxAsyncEditorApi;
  initial: string;
  done: () => void;
}) {
  const [range, setRange] = useState(initial);
  const [title, setTitle] = useState("");
  const [by, setBy] = useState("1");
  const [descending, desc] = useState(false);
  const [filter, setFilter] = useState("");
  const [clear, disable] = useState(false);
  const [rows, row] = useState(1);
  const [cols, col] = useState(0);
  const [error, fail] = useState("");
  const [busy, working] = useState(false);
  async function submit() {
    fail("");
    working(true);
    try {
      const cell = target(sheetId, range);
      let version = await api.version();
      const steps: Step[] = [];
      if (name === "Add sheet") steps.push({ op: "addSheet", name: title.trim() || undefined });
      if (name === "Table")
        steps.push({
          op: "addTable",
          target: cell,
          name: title.trim(),
          headerRow: true,
          style: "TableStyleMedium2",
        });
      if (name === "Freeze panes")
        steps.push({ op: "setFreezePanes", target: target(sheetId, "A1"), rows, columns: cols });
      if (name === "Sort" || name === "Filter") {
        const read = await api.readCells({ ranges: [cell] });
        if (!read.ok) {
          check(read);
          return;
        }
        version = read.version;
        const [header, ...data] = read.ranges[0].cells;
        if (!header?.length || !data.length)
          throw Error("Select the header and at least one data row.");
        const key = Number(by) - 1;
        if (!header[key]) throw Error("Choose a column inside the selected range.");
        const region = (first: number, last: number) =>
          target(sheetId, `${data[first][0].a1}:${data[last][header.length - 1].a1}`);
        if (name === "Sort") {
          if (data.some((r) => r.some((v) => v.formula)))
            throw Error("Sort constant values only. Create a SQL view for formula ranges.");
          const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
          const ordered = [...data].sort((a, b) => {
            const av = a[key].value,
              bv = b[key].value;
            const order =
              av.kind === "number" && bv.kind === "number"
                ? av.value - bv.value
                : collator.compare(a[key].displayText, b[key].displayText);
            return descending ? -order : order;
          });
          steps.push({
            op: "setCellValues",
            target: region(0, data.length - 1),
            values: ordered.map((r) => r.map((v) => v.value)),
          });
        } else {
          steps.push({ op: "setAutoFilter", target: cell, enabled: !clear });
          if (clear || filter) {
            const hidden = data.map(
              (r) => !clear && !r[key].displayText.toLowerCase().includes(filter.toLowerCase()),
            );
            for (let first = 0; first < hidden.length; ) {
              let last = first;
              while (last + 1 < hidden.length && hidden[last + 1] === hidden[first]) last++;
              steps.push({
                op: "setRowsHidden",
                target: region(first, last),
                hidden: hidden[first],
              });
              first = last + 1;
            }
          }
        }
      }
      const result = await api.applyEdits({
        expectVersion: version,
        source: "host",
        history: "separate",
        steps,
      });
      check(result);
      done();
    } catch (e) {
      fail(asError(e));
    } finally {
      working(false);
    }
  }
  return (
    <Modal
      title={name}
      close={() => {
        if (!busy) done();
      }}
    >
      <form
        className="rb-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {name !== "Add sheet" && name !== "Freeze panes" && (
          <label>
            Range in {sheet}
            <input
              required
              placeholder="A1:C20"
              value={range}
              onChange={(e) => setRange(e.target.value)}
            />
          </label>
        )}
        {(name === "Add sheet" || name === "Table") && (
          <label>
            Name
            <input
              value={title}
              required={name === "Table"}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
        )}
        {name === "Table" && <p>The first row supplies column headers.</p>}
        {(name === "Sort" || name === "Filter") && (
          <label>
            Column position in range
            <input
              type="number"
              min={1}
              value={by}
              required
              onChange={(e) => setBy(e.target.value)}
            />
          </label>
        )}
        {name === "Sort" && (
          <>
            <label className="check">
              <input
                type="checkbox"
                checked={descending}
                onChange={(e) => desc(e.target.checked)}
              />
              Descending
            </label>
            <p>
              Sort values below the header. Include all related columns. Styles stay in their
              current cells.
            </p>
          </>
        )}
        {name === "Filter" && (
          <>
            <label>
              Contains
              <input
                placeholder="Leave blank to add filter buttons only"
                disabled={clear}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </label>
            <label className="check">
              <input type="checkbox" checked={clear} onChange={(e) => disable(e.target.checked)} />
              Clear filter and show all rows
            </label>
            <p>
              Filtering sets row visibility for the whole range below the header, including manually
              hidden rows.
            </p>
          </>
        )}
        {name === "Freeze panes" && (
          <>
            <label>
              Top rows
              <input
                type="number"
                min={0}
                value={rows}
                onChange={(e) => row(Number(e.target.value))}
              />
            </label>
            <label>
              Left columns
              <input
                type="number"
                min={0}
                value={cols}
                onChange={(e) => col(Number(e.target.value))}
              />
            </label>
            <p>Set both to zero to unfreeze the worksheet.</p>
          </>
        )}
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button className="rb-btn" type="button" disabled={busy} onClick={done}>
            Cancel
          </button>
          <button className="rb-btn primary" disabled={busy} type="submit">
            {busy ? "Applying…" : "Apply"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
