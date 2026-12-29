import { Download, FileScan, Pin, ScanText } from "lucide-react";
import { useState } from "react";
import { destination, type Meta } from "../bridge";
import { Modal } from "../ui";

const languages = {
  eng: "English",
  rus: "Russian",
  deu: "German",
  fra: "French",
  spa: "Spanish",
  por: "Portuguese",
  ita: "Italian",
  ukr: "Ukrainian",
};
export const languageKey = "pdf-ocr-languages";
export function languageSetting() {
  return (
    localStorage
      .getItem(languageKey)
      ?.split(",")
      .filter((code) => Object.hasOwn(languages, code))
      .join(",") || "eng,rus"
  );
}
export function normalizeRange(raw: string, total: number) {
  const values = raw.trim().split(/\s*[:–-]\s*/);
  const first = Number(values[0]);
  const last = Number(values[1] ?? values[0]);
  if (
    !values.every((n) => /^\d+$/.test(n)) ||
    values.length > 2 ||
    first < 1 ||
    last < first ||
    last > total
  )
    return null;
  return first === last ? String(first) : `${first}:${last}`;
}
export type PdfAction = "ocr" | "export" | "pin";
export type PdfRun = {
  mode: "ocr" | "pdfExport";
  range?: string;
  to?: string;
  format?: string;
  search?: string;
  languages?: string;
  force?: boolean;
};
export default function PdfActions({
  action,
  meta,
  active,
  languages: codes,
  close,
  onLanguages,
  onPin,
  pinned,
  ocrRange,
  run,
  report,
  clear,
}: {
  action: PdfAction;
  meta: Meta;
  active: number;
  languages: string;
  close: () => void;
  onLanguages: (next: string) => void;
  onPin: (range?: string) => void;
  pinned?: string;
  ocrRange?: string;
  run: (request: PdfRun) => void;
  report: (error: unknown) => void;
  clear: () => void;
}) {
  const info = meta.pdf;
  const total = info?.pages.length ?? 0;
  const all = `1:${total}`;
  const [raw, setRaw] = useState(
    action === "pin"
      ? (pinned ?? String(active))
      : action === "ocr"
        ? (ocrRange ?? pinned ?? all)
        : all,
  );
  const [pack, select] = useState(codes.split(","));
  const [force, refresh] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [format, choose] = useState(info?.signed ? "pdf" : "searchable-pdf");
  const [busy, wait] = useState(false);
  const range = normalizeRange(raw, total);
  const pageChoice = action !== "export" || format === "txt" || format === "md";
  const title =
    action === "pin"
      ? "Choose pages for actions"
      : action === "ocr"
        ? "Recognize text"
        : "Export a copy";
  const saveLanguages = () => onLanguages(pack.join(","));
  const submit = async () => {
    if (action === "pin") {
      if (range) onPin(range);
    } else if (action === "ocr") {
      saveLanguages();
      if (range) run({ mode: "ocr", range, languages: pack.join(","), force });
    } else {
      const ext = format === "md" || format === "txt" ? format : "pdf";
      const suffix = format === "searchable-pdf" ? " searchable" : format === "pdf" ? " copy" : "";
      const suggested = meta.path.replace(/\.pdf$/i, `${suffix}.${ext}`);
      wait(true);
      try {
        const to = await destination(ext, suggested);
        if (!to) return;
        run({
          mode: "pdfExport",
          format,
          to,
          range: pageChoice ? (range ?? undefined) : undefined,
        });
      } catch (e) {
        report(e);
        return;
      } finally {
        wait(false);
      }
    }
    close();
  };
  return (
    <Modal title={title} close={close}>
      <form
        className="rb-form pdf-actions"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="rb-row">
          <FileScan size={16} />
          <strong className="ellipsis">{meta.name}</strong>
          <span className="spacer" />
          <span>
            {total} {total === 1 ? "page" : "pages"}
          </span>
        </div>
        {action === "export" && (
          <>
            <label>
              Export as
              <select value={format} onChange={(e) => choose(e.target.value)}>
                <option value="searchable-pdf" disabled={info?.signed}>
                  Searchable PDF
                </option>
                <option value="txt">Plain text</option>
                <option value="md">Markdown</option>
                <option value="pdf">Original PDF</option>
              </select>
            </label>
            {info?.signed && (
              <p>
                This document is signed. Export text or keep the original signature in an unchanged
                copy.
              </p>
            )}
            <p>
              {format === "pdf"
                ? "Make an exact copy without running OCR."
                : format === "searchable-pdf"
                  ? "Keep the original pages and add a selectable text layer to scans."
                  : "Save extracted text as a new editable file with page breaks."}
            </p>
            {format !== "pdf" && (
              <p>
                Recognition languages ·{" "}
                {codes
                  .split(",")
                  .map((id) => languages[id as keyof typeof languages])
                  .join(", ")}
              </p>
            )}
          </>
        )}
        {action === "ocr" && (
          <>
            <p>
              Recognition runs on this computer. Pages with embedded text use it first. Choose the
              languages in the document for better results.
            </p>
            <fieldset className="pdf-languages">
              <legend>Offline languages</legend>
              {Object.entries(languages).map(([id, label]) => (
                <label key={id} className="check">
                  <input
                    type="checkbox"
                    checked={pack.includes(id)}
                    onChange={(e) =>
                      select(e.target.checked ? [...pack, id] : pack.filter((code) => code !== id))
                    }
                  />
                  {label}
                </label>
              ))}
            </fieldset>
          </>
        )}
        {pageChoice && (
          <>
            <label>
              Pages
              <input
                required
                aria-invalid={!range}
                placeholder="2:7"
                value={raw}
                onChange={(e) => setRaw(e.target.value)}
              />
            </label>
            <div className="rb-row">
              <button type="button" className="link" onClick={() => setRaw(String(active))}>
                Current page
              </button>
              <button className="link" type="button" onClick={() => setRaw(`1:${total}`)}>
                All pages
              </button>
              <span className="spacer" />
              <span className="muted">Use a number or range like 2:7</span>
            </div>
            {!range && (
              <p role="alert" className="form-error">
                Enter pages from 1 to {total} in increasing order.
              </p>
            )}
          </>
        )}
        {action === "ocr" && (
          <>
            <label className="check">
              <input type="checkbox" checked={force} onChange={(e) => refresh(e.target.checked)} />
              Recognize again, including cached pages
            </label>
            {confirmClear ? (
              <div className="rb-row">
                <span className="muted">Remove cached OCR for all pages?</span>
                <span className="spacer" />
                <button type="button" className="rb-btn" onClick={() => setConfirmClear(false)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="rb-btn danger"
                  onClick={() => {
                    clear();
                    close();
                  }}
                >
                  Clear cache
                </button>
              </div>
            ) : (
              <button type="button" className="link" onClick={() => setConfirmClear(true)}>
                Clear this document’s recognition cache
              </button>
            )}
          </>
        )}
        {action === "pin" && (
          <p>
            Use these pages for the next action. You can review the scope before copying a task or
            sending extracted text to a provider.
          </p>
        )}
        <div className="modal-actions">
          {action === "pin" && pinned && (
            <button
              className="link"
              type="button"
              onClick={() => {
                onPin();
                close();
              }}
            >
              Clear pin
            </button>
          )}
          {action === "ocr" && (
            <button
              type="button"
              className="rb-btn"
              disabled={!pack.length}
              onClick={() => {
                saveLanguages();
                close();
              }}
            >
              Save languages
            </button>
          )}
          <button type="button" className="rb-btn" onClick={close}>
            Cancel
          </button>
          <button
            type="submit"
            className="rb-btn primary"
            disabled={busy || !pack.length || (pageChoice && !range)}
          >
            {action === "pin" ? (
              <>
                <Pin size={14} />
                Pin pages
              </>
            ) : action === "export" ? (
              <>
                <Download size={14} />
                Choose location…
              </>
            ) : (
              <>
                <ScanText size={14} />
                Recognize
              </>
            )}
          </button>
        </div>
      </form>
    </Modal>
  );
}
