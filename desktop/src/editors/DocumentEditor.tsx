import { DocxEditor, type DocxEditorRef } from "@betteroffice/docx-react";
import "@betteroffice/docx-react/styles.css";
import { configureDefaultFonts } from "@betteroffice/docx/layout";
import * as fonts from "@betteroffice/fonts";
import { useCallback, useEffect, useRef, useState } from "react";
import { asError } from "../bridge";
import type { EditorProps } from "../session";
import "./office.css";

configureDefaultFonts({ fonts });
const tracking = { appearance: "word" } as const;

export default function DocumentEditor({ doc, report, save }: EditorProps) {
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState("");
  const handleError = useCallback(
    (e: unknown) => {
      setLoadError(asError(e));
      report(e);
    },
    [report],
  );
  const editor = useRef<DocxEditorRef | null>(null);
  const warning = useRef("");
  const ready = useCallback(
    (api: DocxEditorRef) => {
      editor.current = api;
      setLoaded(true);
      doc.editor = {
        snapshot: async () => {
          await api.flushPendingInput();
          warning.current = "";
          const result = await api.save();
          if (warning.current) throw Error(warning.current);
          if (!result) throw Error("The document is still loading. Try saving again.");
          return new Uint8Array(result);
        },
        reveal: async ({ part, quote }) => {
          const matches = quote ? await api.findParagraphs(quote, { limit: 2 }) : [];
          const id =
            matches.length === 1
              ? matches[0].paraId
              : (await api.getParagraphIdentities()).paragraphs[part - 1]?.session?.paraId;
          if (!id || !(await api.scrollToParagraph(id)))
            throw Error("Open the evidence preview to see this paragraph.");
        },
      };
    },
    [doc],
  );
  useEffect(
    () => () => {
      editor.current = null;
      doc.editor = null;
    },
    [doc],
  );
  const update = useCallback(() => {
    const instance = editor.current;
    if (!instance) return;
    void instance
      .readSelectionInfo()
      .then((info) => {
        if (instance !== editor.current) return;
        const text = info?.selectedText || undefined;
        doc.setSelection({
          text,
          detail: text ? `${text.length.toLocaleString()} characters selected` : undefined,
        });
      })
      .catch(report);
  }, [doc, report]);
  return (
    <div
      className="office-frame document-frame"
      aria-busy={!loaded && !loadError}
      inert={!loaded}
      data-message={!loaded ? loadError || "Opening document…" : undefined}
    >
      {/* The editor flushes pending input before changing mode. Let its own
          worker apply the change without a second React state transition. */}
      <DocxEditor
        documentBuffer={doc.initial}
        fileName={doc.meta.name}
        trackedChanges={tracking}
        author="Local author"
        colorMode="light"
        showFileOpen={false}
        showHelpMenu={false}
        onReady={ready}
        onDocumentChange={doc.change}
        onSelectionChange={update}
        showRuler
        onSaveRequest={() => {
          save();
          return false;
        }}
        downloadOnSave={false}
        onSave={(_, info) => {
          if (
            info?.structureDropped?.length ||
            info?.keptUnchanged?.structure ||
            info?.keptUnchanged?.paragraphs.length
          )
            warning.current =
              "Some Word changes could not be preserved. Undo the last structural edit and retry.";
        }}
        onError={handleError}
      />
    </div>
  );
}
