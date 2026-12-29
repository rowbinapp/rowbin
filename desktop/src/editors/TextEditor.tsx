import { redo, undo } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { openSearchPanel } from "@codemirror/search";
import { basicSetup, EditorView } from "codemirror";
import {
  Bold,
  Code,
  Heading2,
  Italic,
  List,
  ListTree,
  Redo2,
  Search,
  Undo2,
  WrapText,
} from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { textCodec } from "../bridge";
import { Markdown } from "../Markdown";
import type { EditorProps } from "../session";
import { IconButton } from "../ui";
import "./text.css";

type View = "Source" | "Split" | "Preview";
export default function TextEditor({ doc, active }: EditorProps) {
  const isMarkdown = doc.meta.kind === "md";
  const codec = useMemo(() => textCodec(doc.initial), [doc.initial]);
  const [mode, setMode] = useState<View>(
    isMarkdown && codec.raw.length < 300_000 ? "Split" : "Source",
  );
  const [wrapped, setWrapped] = useState(true);
  const [text, setText] = useState(codec.raw);
  const preview = useDeferredValue(text);
  const container = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const [outline, setOutline] = useState(false);
  const headings = useMemo(() => {
    if (!isMarkdown || !outline) return [];
    let fenced = false;
    return preview.split(/\r\n?|\n/).flatMap((line, index) => {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      const match = !fenced && /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      return match ? [{ n: index + 1, title: match[2], level: match[1].length }] : [];
    });
  }, [isMarkdown, outline, preview]);
  useEffect(() => {
    if (!container.current) return;
    const current = (cm: EditorView) => {
      const {
        doc: content,
        selection: { main },
      } = cm.state;
      const line = content.lineAt(main.head);
      const from = content.lineAt(main.from);
      return {
        line: main.empty ? undefined : from.number,
        character: main.empty
          ? undefined
          : Array.from(content.sliceString(from.from, main.from)).length + 1,
        text: main.empty ? undefined : content.sliceString(main.from, main.to),
        detail: `Ln ${line.number}, Col ${main.head - line.from + 1}${main.empty ? "" : ` · ${main.to - main.from} selected`}`,
      };
    };
    const cm = new EditorView({
      parent: container.current,
      doc: codec.raw.replace(/\r\n?/g, "\n"),
      extensions: [
        basicSetup,
        EditorView.contentAttributes.of({
          "aria-label": isMarkdown ? "Markdown source" : "Plain text",
        }),
        ...(isMarkdown ? [markdown()] : []),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            if (isMarkdown) setText(update.state.doc.toString());
            doc.change();
          }
          if (update.docChanged || update.selectionSet) doc.setSelection(current(update.view));
        }),
      ],
    });
    view.current = cm;
    doc.editor = {
      snapshot: async () => codec.encode(cm.state.doc.sliceString(0, undefined, codec.eol)),
      reveal: ({ part, endPart, firstCharacter, lastCharacter }) => {
        setMode((old) => (old === "Preview" ? "Source" : old));
        const line = cm.state.doc.line(part);
        const end = cm.state.doc.line(endPart ?? part);
        const anchor = firstCharacter
          ? line.from +
            Array.from(line.text)
              .slice(0, firstCharacter - 1)
              .join("").length
          : line.from;
        const head =
          lastCharacter === undefined
            ? end.to
            : end.from + Array.from(end.text).slice(0, lastCharacter).join("").length;
        queueMicrotask(() => {
          if (view.current !== cm) return;
          cm.dispatch({ selection: { anchor, head }, scrollIntoView: true });
          cm.focus();
        });
      },
    };
    doc.setSelection(current(cm));
    return () => {
      cm.destroy();
      view.current = null;
      doc.editor = null;
    };
  }, [doc, codec, isMarkdown]);
  useEffect(() => {
    if (active && mode !== "Preview") {
      view.current?.requestMeasure();
      view.current?.focus();
    }
  }, [active, mode]);
  function editSource(fn: (cm: EditorView) => void) {
    if (mode === "Preview") setMode("Source");
    requestAnimationFrame(() => {
      if (view.current) {
        fn(view.current);
        view.current.focus();
      }
    });
  }
  function wrap(before: string, after = before, sample = "text") {
    editSource((cm) => {
      const selection = cm.state.selection.main;
      const selected = cm.state.sliceDoc(selection.from, selection.to) || sample;
      const anchor = selection.from + before.length;
      cm.dispatch({
        changes: { from: selection.from, to: selection.to, insert: before + selected + after },
        selection: { anchor, head: anchor + selected.length },
        scrollIntoView: true,
      });
    });
  }
  return (
    <>
      <div className="rb-tools" role="toolbar" aria-label="Text formatting">
        <IconButton label="Undo" onClick={() => editSource(undo)} icon={Undo2} />
        <IconButton label="Redo" onClick={() => editSource(redo)} icon={Redo2} />
        <span className="divider" />
        <IconButton
          icon={Search}
          label="Find and replace"
          onClick={() => {
            if (mode === "Preview") setMode("Source");
            requestAnimationFrame(() => {
              if (view.current) openSearchPanel(view.current);
            });
          }}
        />
        <IconButton
          icon={WrapText}
          label="Wrap lines"
          pressed={wrapped}
          onClick={() => {
            setWrapped(!wrapped);
            requestAnimationFrame(() => view.current?.requestMeasure());
          }}
        />
        {isMarkdown && (
          <>
            <span className="divider" />
            <IconButton
              label="Outline"
              icon={ListTree}
              pressed={outline}
              onClick={() => setOutline(!outline)}
            />
            <IconButton
              label="Heading"
              icon={Heading2}
              onClick={() => wrap("## ", "", "Heading")}
            />
            <IconButton label="Bold" icon={Bold} onClick={() => wrap("**")} />
            <IconButton label="Italic" icon={Italic} onClick={() => wrap("_")} />
            <IconButton label="List" icon={List} onClick={() => wrap("- ", "", "Item")} />
            <IconButton label="Code" icon={Code} onClick={() => wrap("`")} />
            <div className="spacer" />
            <div className="segmented">
              {(["Source", "Split", "Preview"] as const).map((m) => (
                <button type="button" key={m} aria-pressed={mode === m} onClick={() => setMode(m)}>
                  {m}
                </button>
              ))}
            </div>
          </>
        )}
        {!isMarkdown && (
          <>
            <div className="spacer" />
            <span className="muted">
              UTF-8 · {codec.eol === "\r\n" ? "CRLF" : codec.eol === "\r" ? "CR" : "LF"}
            </span>
          </>
        )}
      </div>
      <div className="writing">
        {outline && (
          <nav className="outline" aria-label="Outline">
            <strong>Outline</strong>
            {!headings.length && <p className="muted">Add a heading with #</p>}
            {headings.map((h) => (
              <button
                type="button"
                key={h.n}
                style={{ paddingLeft: h.level * 10 }}
                onClick={() =>
                  editSource((cm) => {
                    const line = cm.state.doc.line(Math.min(cm.state.doc.lines, h.n));
                    cm.dispatch({ selection: { anchor: line.from }, scrollIntoView: true });
                  })
                }
              >
                {h.title}
              </button>
            ))}
          </nav>
        )}
        <div
          className={`source ${wrapped ? "wrapped" : ""}`}
          ref={container}
          hidden={mode === "Preview"}
        />
        {mode !== "Source" && (
          <div className="md-preview">
            <Markdown text={preview} />
          </div>
        )}
      </div>
    </>
  );
}
