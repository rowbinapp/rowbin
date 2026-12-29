import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  ChartColumn,
  CheckSquare,
  Ellipsis,
  FileText,
  GripVertical,
  Heading,
  NotebookText,
  Plus,
  Search,
  Sparkles,
  Table2,
  Trash2,
  Type,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { chart, type SavedChart } from "../charts";
import { Markdown } from "../Markdown";
import { FileIcon, IconButton } from "../ui";
import {
  all,
  type Block,
  columns,
  type Project,
  type ProjectSpace,
  type RecordRow,
  type Rows,
  useProjectData,
} from "./model";
import { Register } from "./Register";

type Context = { hub: ProjectSpace; project: Project };
type Menu = "type" | "document" | "record" | "mention" | "more";
const choices = [
  ["text", "Text", Type],
  ["heading", "Heading", Heading],
  ["todo", "Checklist", CheckSquare],
  ["document", "Document", FileText],
  ["record", "Record", NotebookText],
  ["view", "Table view", Table2],
  ["savedChart", "Create chart", ChartColumn],
  ["chart", "Live chart", ChartColumn],
  ["summary", "Generated summary", Sparkles],
] as const;
const newBlock = (type: Block["type"]): Block => {
  const id = crypto.randomUUID();
  if (type === "view") return { id, type, view: "all" };
  if (type === "chart") return { id, type, view: "all", group: "kind" };
  if (type === "todo") return { id, type, text: "", checked: false };
  return { id, type, text: "" };
};
function SavedPlot({ hub, project, block }: { block: Block } & Context) {
  const [plot, set] = useState<SavedChart>();
  const [error, fail] = useState(false);
  useEffect(() => {
    let active = true;
    const load = () =>
      void chart("get", { id: block.chartId }).then(
        (c) => {
          if (!active) return;
          if (c.source.project !== project.id || c.status !== "saved") {
            fail(true);
            return;
          }
          fail(false);
          set(c);
        },
        () => {
          if (active) fail(true);
        },
      );
    load();
    window.addEventListener("focus", load);
    return () => {
      active = false;
      window.removeEventListener("focus", load);
    };
  }, [block.chartId, project.id]);
  if (error)
    return (
      <p className="muted">Chart unavailable. Remove this block or add another saved chart.</p>
    );
  if (!plot) return <p className="muted">Loading chart…</p>;
  return (
    <button type="button" className="saved-plot" onClick={() => hub.wb.openChart({ id: plot.id })}>
      <img src={`data:image/svg+xml;base64,${plot.svg}`} alt={plot.spec.title} />
      <span className="rb-row">
        <ChartColumn size={14} />
        {plot.stale ? "Source changed · last saved result" : "Saved chart"} · Version {plot.version}
        <span className="spacer" />
        Open chart <ArrowUpRight size={14} />
      </span>
    </button>
  );
}
function Chart({ project, block, hub }: Context & { block: Block }) {
  const { data, error } = useProjectData<{ label: string; value: number }[]>(
    "chart",
    { project: project.id, view: block.view, group: block.group, value: block.value },
    project.epoch,
  );
  if (error) return <p className="form-error">{error}</p>;
  if (!data?.length) return <p className="muted">No matching records.</p>;
  const visible = data.slice(0, 12);
  const max = Math.max(1, ...visible.map((s) => Math.abs(s.value)));
  return (
    <figure className="project-chart">
      {visible.map((item, i) => (
        <div className={`chart-line tone-${i % 5}`} key={item.label}>
          <span title={item.label} className="ellipsis">
            {item.label}
          </span>
          <span className="bar-area">
            <i style={{ width: `${(Math.abs(item.value) / max) * 100}%` }} />
          </span>
          <button
            type="button"
            className="calc-value"
            title="Show calculation"
            onClick={() =>
              hub.wb.showCalculation({
                op: "project",
                title: item.label,
                params: {
                  project: project.id,
                  view: block.view,
                  group: block.group,
                  value: block.value || undefined,
                  category: item.label,
                  projectVersion: project.version,
                  epoch: project.epoch,
                },
              })
            }
          >
            <strong>{item.value.toLocaleString(undefined, { maximumFractionDigits: 4 })}</strong>
          </button>
        </div>
      ))}
      {visible.length < data.length && (
        <figcaption>Showing 12 of {data.length} groups by value.</figcaption>
      )}
    </figure>
  );
}
function jump(hub: ProjectSpace, row: RecordRow, record = false) {
  if (record) hub.open({ type: "record", file: row.id });
  else void hub.wb.run(() => hub.openFile(row.path, row.revision));
}
function Reference({ hub, project, block }: { block: Block } & Context) {
  const { data } = useProjectData<Rows>(
    "records",
    { project: project.id, file: block.file },
    project.epoch,
  );
  const row = data?.items[0];
  return (
    <button
      type="button"
      className="reference-block rb-row"
      disabled={!row || row.state === "missing"}
      onClick={() => row && jump(hub, row, block.type === "record")}
    >
      {row ? <FileIcon kind={row.kind} size={18} /> : <FileText size={18} />}
      <span className="ellipsis">{row?.name ?? (data ? "Source unavailable" : "Loading…")}</span>
      <small>{block.type === "record" ? "Record" : "Document"}</small>
      <span className="spacer" />
      <ArrowUpRight size={14} />
    </button>
  );
}
function Picker({
  project,
  mode,
  register,
  choose,
  close,
}: {
  project: Project;
  mode: Menu;
  register: boolean;
  choose: (row: RecordRow, record: boolean) => void;
  close: () => void;
}) {
  const [filter, find] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const { data } = useProjectData<Rows>(
    "records",
    { project: project.id, filter, limit: 40 },
    project.epoch,
    70,
  );
  useEffect(() => {
    input.current?.focus();
  }, []);
  return (
    <div className="block-picker">
      <label className="rb-search">
        <Search size={14} />
        <input
          ref={input}
          aria-label="Find a reference"
          placeholder={register ? "Find a document or record" : "Find a document"}
          value={filter}
          onChange={(e) => find(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && data?.items[0]) choose(data.items[0], mode === "record");
            if (e.key === "Escape") close();
          }}
        />
      </label>
      <div className="picker-results">
        {data?.items.map((row) => (
          <div className="rb-row" key={row.id}>
            <button className="rb-row" type="button" onClick={() => choose(row, mode === "record")}>
              <FileIcon kind={row.kind} />
              <span className="ellipsis">{row.name}</span>
            </button>
            {register && mode === "mention" && (
              <button
                type="button"
                title={`Mention record ${row.name}`}
                onClick={() => choose(row, true)}
              >
                Record
              </button>
            )}
          </div>
        ))}
        {data && !data.items.length && <p className="muted">No matches</p>}
      </div>
    </div>
  );
}
function Text({
  hub,
  block,
  patch,
  focus,
  caret,
  blur,
  menu,
  insert,
  onEdit,
}: {
  hub: ProjectSpace;
  block: Block;
  patch: (change: Partial<Block>) => void;
  focus: boolean;
  caret?: number;
  blur: () => void;
  menu: (mode: Menu, at?: number) => void;
  insert: (type: Block["type"]) => void;
  onEdit: () => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const text = block.text ?? "";
  useLayoutEffect(() => {
    const el = input.current;
    if (!el || el.value !== text) return;
    el.style.height = "1px";
    el.style.height = `${el.scrollHeight + 1}px`;
    if (focus && (document.activeElement !== el || caret !== undefined)) {
      const pos = caret !== undefined ? Math.min(caret, text.length) : text.length;
      el.focus();
      el.setSelectionRange(pos, pos);
    }
  }, [text, focus, caret]);
  function reference(file: string, type: "document" | "record") {
    if (type === "record") hub.open({ type: "record", file });
    else
      void hub.wb.run(async () => {
        const { items } = await hub.call<Rows>("records", { file });
        if (!items[0]) throw Error("Source unavailable");
        jump(hub, items[0]);
      });
  }
  return (
    <div className={`page-text page-${block.type} ${block.checked ? "checked" : ""}`}>
      {block.type === "todo" && (
        <input
          aria-label="Checklist item"
          type="checkbox"
          checked={!!block.checked}
          onChange={(e) => patch({ checked: e.target.checked })}
        />
      )}
      {block.type === "summary" && <Sparkles size={16} />}
      {focus || !text ? (
        <textarea
          rows={1}
          ref={input}
          aria-label={`Edit ${block.type} block`}
          value={text}
          placeholder={
            block.type === "heading"
              ? "Heading"
              : block.type === "todo"
                ? "To do"
                : "Write something, type / for blocks or @ to mention…"
          }
          onFocus={onEdit}
          onBlur={blur}
          onChange={(e) => {
            const value = e.target.value;
            if (value === "/") {
              menu("type");
              return;
            }
            const pos = e.target.selectionStart ?? value.length;
            if (
              pos > 0 &&
              value[pos - 1] === "@" &&
              (pos === 1 || /\s/.test(value[pos - 2] ?? ""))
            ) {
              patch({ text: value.slice(0, pos - 1) + value.slice(pos) });
              menu("mention", pos - 1);
              return;
            }
            patch({ text: value });
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.currentTarget.blur();
              return;
            }
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              e.currentTarget.selectionEnd === text.length
            ) {
              e.preventDefault();
              if (!text && block.type === "todo") patch({ type: "text", checked: false });
              else insert(block.type === "todo" ? "todo" : "text");
            }
          }}
        />
      ) : (
        <div className="block-render">
          <Markdown text={text} reference={reference} />
          <button
            type="button"
            className="edit-block"
            onClick={onEdit}
            aria-label={`Edit ${block.type} block`}
          />
        </div>
      )}
    </div>
  );
}
export function Overview({ hub, project }: Context) {
  const blocks = hub.blocks;
  const [active, edit] = useState("");
  const [caret, setCaret] = useState<{ id: string; pos: number }>();
  const [menu, show] = useState<{ id: string; mode: Menu; replace?: boolean; at?: number }>();
  const [drag, setDrag] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.scrollIntoView({ block: "nearest" });
    const outside = (e: Event) => {
      if (!menuRef.current?.contains(e.target as Node)) show(undefined);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") show(undefined);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", esc);
    };
  }, [menu]);
  function patch(id: string, change: Partial<Block>) {
    setCaret(undefined);
    hub.edit(hub.blocks.map((b) => (b.id === id ? { ...b, ...change } : b)));
  }
  function insert(id: string, block: Block, replace = false) {
    const next = [...hub.blocks];
    const index = id ? next.findIndex((b) => b.id === id) : next.length - 1;
    next.splice(index + (replace ? 0 : 1), replace ? 1 : 0, block);
    hub.edit(next);
    if (block.text !== undefined) edit(block.id);
    show(undefined);
  }
  function move(source: string, n: number) {
    if (!source || n < 0 || n >= blocks.length) return;
    const next = [...blocks];
    const from = next.findIndex((b) => b.id === source);
    if (from < 0) return;
    next.splice(n, 0, ...next.splice(from, 1));
    hub.edit(next);
    show(undefined);
  }
  function choose(type: Block["type"]) {
    if (!menu) return;
    if (type === "record" || type === "document") {
      show({ ...menu, mode: type });
      return;
    }
    if (type === "savedChart") {
      show(undefined);
      hub.wb.launch("chart");
      return;
    }
    if (type === "summary") {
      show(undefined);
      hub.wb.launch(
        "summary",
        "Summarize the main findings and cite the source documents. Propose the summary as an overview block.",
      );
      return;
    }
    insert(menu.id, newBlock(type), menu.replace);
  }
  function mention(row: RecordRow, record: boolean) {
    if (!menu) return;
    const type = record ? "record" : "document";
    const current = hub.blocks.find((b) => b.id === menu.id);
    if (menu.mode === "mention" && current) {
      const name = row.name.replace(/[[\]]/g, "");
      const body = current.text ?? "";
      const at = Math.min(menu.at ?? body.length, body.length);
      const token = `[@${name}](#rb-ref-${type}-${row.id}) `;
      const nextText = body.slice(0, at) + token + body.slice(at);
      patch(current.id, { text: nextText });
      edit(current.id);
      setCaret({ id: current.id, pos: at + token.length });
      show(undefined);
    } else insert(menu.id, { id: crypto.randomUUID(), type, file: row.id }, menu.replace);
  }
  function popover(i: number) {
    if (!menu) return;
    return (
      <div className="block-popover" ref={menuRef}>
        {menu.mode === "type" ? (
          choices
            .filter(([type]) => {
              if (type === "chart" || type === "savedChart") return hub.wb.features.charts;
              if (type === "view" || type === "record") return hub.wb.features.register;
              return true;
            })
            .map(([type, label, Icon]) => (
              <button type="button" key={type} onClick={() => choose(type)}>
                <Icon size={15} />
                {label}
              </button>
            ))
        ) : menu.mode === "more" ? (
          <>
            <button type="button" disabled={!i} onClick={() => move(menu.id, i - 1)}>
              <ArrowUp size={14} />
              Move up
            </button>
            <button
              type="button"
              disabled={i === blocks.length - 1}
              onClick={() => move(menu.id, i + 1)}
            >
              <ArrowDown size={14} />
              Move down
            </button>
            <button
              type="button"
              className="danger"
              onClick={() => {
                hub.edit(blocks.filter((b) => b.id !== menu.id));
                show(undefined);
              }}
            >
              <Trash2 size={14} />
              Delete block
            </button>
          </>
        ) : (
          <Picker
            project={project}
            mode={menu.mode}
            register={hub.wb.features.register}
            choose={mention}
            close={() => show(undefined)}
          />
        )}
      </div>
    );
  }
  return (
    <div className="page-blocks">
      {hub.conflict && (
        <div className="conflict">
          <span>{hub.conflict}</span>
          <button
            className="rb-btn"
            type="button"
            onClick={() => hub.wb.run(() => hub.resolve(false))}
          >
            Reload
          </button>
          <button
            className="rb-btn"
            type="button"
            onClick={() => hub.wb.run(() => hub.resolve(true))}
          >
            Keep draft
          </button>
        </div>
      )}
      {blocks.map((block, i) => {
        const update = (change: Partial<Block>) => patch(block.id, change);
        const selectView = (
          <select
            aria-label="Embedded view"
            value={block.view}
            onChange={(e) => update({ view: e.target.value })}
          >
            {[all, ...project.layout.views].map((v) => (
              <option value={v.id} key={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        );
        return (
          <fieldset
            aria-label={`Block ${i + 1}`}
            className={`page-block ${drag === block.id ? "dragging" : ""}`}
            key={block.id}
            onDragOver={(e) => {
              if (drag) e.preventDefault();
            }}
            onDrop={(e) => {
              if (drag) {
                e.preventDefault();
                move(drag, i);
                setDrag("");
              }
            }}
          >
            <div className="block-handle">
              <IconButton
                icon={Plus}
                label="Insert after"
                onClick={() => show({ id: block.id, mode: "type" })}
              />
              <button
                type="button"
                className="rb-icon"
                title="Move or delete block"
                aria-label="Block actions"
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData("text/plain", block.id);
                  setDrag(block.id);
                }}
                onDragEnd={() => setDrag("")}
                onClick={() => show({ id: block.id, mode: "more" })}
              >
                <GripVertical size={15} />
              </button>
            </div>
            {block.type === "savedChart" ? (
              <SavedPlot
                key={`${project.epoch}-${hub.wb.chartSerial}`}
                hub={hub}
                project={project}
                block={block}
              />
            ) : block.type === "view" || block.type === "chart" ? (
              <>
                <div className="rb-row embed-controls">
                  {block.type === "view" ? <Table2 size={15} /> : <ChartColumn size={15} />}
                  {(block.type === "chart" ? hub.wb.features.charts : hub.wb.features.register) &&
                    selectView}
                  {block.type === "chart" && hub.wb.features.charts && (
                    <>
                      <select
                        aria-label="Chart group"
                        value={block.group}
                        onChange={(e) => update({ group: e.target.value })}
                      >
                        {columns(project.layout.fields).map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.label}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label="Chart measure"
                        value={block.value ?? ""}
                        onChange={(e) => update({ value: e.target.value })}
                      >
                        <option value="">Count</option>
                        {project.layout.fields
                          .filter((f) => ["currency", "number"].includes(f.type))
                          .map((f) => (
                            <option value={f.id} key={f.id}>
                              Sum of {f.label}
                            </option>
                          ))}
                      </select>
                    </>
                  )}
                  <div className="spacer" />
                  <IconButton
                    label="Manage block"
                    icon={Ellipsis}
                    onClick={() => show({ id: block.id, mode: "more" })}
                  />
                </div>
                {block.type === "view" ? (
                  <Register hub={hub} project={project} embed={block.view ?? "all"} />
                ) : (
                  <Chart hub={hub} project={project} block={block} />
                )}
              </>
            ) : block.type === "document" || block.type === "record" ? (
              <Reference hub={hub} project={project} block={block} />
            ) : (
              <Text
                hub={hub}
                block={block}
                patch={update}
                focus={active === block.id}
                caret={caret?.id === block.id ? caret.pos : undefined}
                onEdit={() => edit(block.id)}
                blur={() => {
                  if (menu?.id !== block.id) edit("");
                }}
                menu={(mode, at) => show({ mode, id: block.id, replace: !block.text, at })}
                insert={(type) => insert(block.id, newBlock(type))}
              />
            )}
            {menu?.id === block.id && popover(i)}
          </fieldset>
        );
      })}
      <div className="block-end">
        <button className="rb-row" type="button" onClick={() => show({ id: "", mode: "type" })}>
          <Plus size={15} />
          Add block
        </button>
        {menu?.id === "" && popover(blocks.length)}
      </div>
    </div>
  );
}
