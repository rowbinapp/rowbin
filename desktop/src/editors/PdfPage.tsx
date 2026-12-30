import { AlertCircle, RotateCw } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import { asError, type Meta, rpc } from "../bridge";

type Word = {
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  angle: number;
  newline: boolean;
};
type TextLayer = {
  text: string;
  words: Word[];
  method: "embedded" | "ocr" | "mixed" | "blank";
  confidence: number | null;
  detectedScript?: string;
};
export type PageStatus = {
  pending?: boolean;
  message: string;
  error?: boolean;
  detectedScript?: string;
};
export type Placement = {
  page: number;
  top: number;
  width: number;
  height: number;
  outerWidth: number;
  outerHeight: number;
};
type Props = { meta: Meta; page: number };

function usePageRequest<T>(
  op: "pdfRender" | "pdfPage",
  meta: Meta,
  page: number,
  width: number,
  languages: string,
  enabled: boolean,
  generation: number,
) {
  const { path, revision } = meta;
  const [result, set] = useState<{ value?: T; error?: string; pending?: boolean }>({});
  useEffect(() => {
    if (!enabled) {
      set({});
      return;
    }
    const ticket = `${generation}-${crypto.randomUUID()}`;
    let stale = false;
    let running = false;
    set((previous) => ({ value: op === "pdfRender" ? previous.value : undefined, pending: true }));
    const timer = setTimeout(
      () => {
        running = true;
        rpc<T>(op, { path, revision, page, width, languages, ticket }).then(
          (value) => {
            running = false;
            if (!stale) set({ value });
          },
          (err) => {
            running = false;
            if (!stale) set({ error: asError(err) });
          },
        );
      },
      op === "pdfRender" ? 60 : 110,
    );
    return () => {
      stale = true;
      clearTimeout(timer);
      if (running) void rpc("pdfStop", { ticket }).catch(() => {});
    };
  }, [op, path, revision, page, width, languages, enabled, generation]);
  return result;
}

export const Thumbnail = memo(function Thumbnail({
  meta,
  page,
  rotation,
}: Props & { rotation: number }) {
  const image = usePageRequest<{ image: string }>("pdfRender", meta, page, 164, "", true, 0);
  return image.value ? (
    <img
      draggable={false}
      src={`data:image/png;base64,${image.value.image}`}
      style={{ transform: `rotate(${rotation}deg)` }}
      alt=""
    />
  ) : image.error ? (
    <AlertCircle aria-label={image.error} size={13} />
  ) : null;
});

// Scale each selectable word to the exact box rather than assuming that the
// source document, OCR engine and webview have the same fonts or metrics.
const measure = document.createElement("canvas").getContext("2d");
if (measure) measure.font = "100px Arial";
const Overlay = memo(function Overlay({
  layer,
  width,
  height,
  query,
}: {
  layer: TextLayer;
  width: number;
  height: number;
  query: string;
}) {
  const highlights = useMemo(() => {
    const found = new Set<number>();
    if (!query) return found;
    const text = layer.text.toLowerCase().replaceAll("\n", " ");
    const needle = query.toLowerCase();
    let pos = text.indexOf(needle);
    let start = 0;
    for (const [i, word] of layer.words.entries()) {
      const end = start + word.text.toLowerCase().length;
      while (pos !== -1 && pos + needle.length <= start)
        pos = text.indexOf(needle, pos + needle.length);
      if (pos === -1) break;
      if (start < pos + needle.length && pos < end) found.add(i);
      start = end + 1;
    }
    return found;
  }, [layer, query]);
  return (
    <div className="pdf-text-layer">
      {layer.words.map((word, i) => {
        const vertical = word.angle === 90 || word.angle === 270;
        const wide = vertical ? word.h * height : word.w * width;
        const high = vertical ? word.w * width : word.h * height;
        const length = Math.max(1, measure?.measureText(word.text).width ?? word.text.length * 50);
        return (
          <span
            key={i}
            data-match={highlights.has(i) || undefined}
            style={{
              left: (word.x + word.w / 2) * width,
              top: (word.y + word.h / 2) * height,
              width: length,
              height: 100,
              transform: `translate(-50%,-50%) rotate(${word.angle}deg) scale(${wide / length},${high / 100})`,
            }}
          >
            {word.text}
            {layer.words[i + 1]?.newline ? "\n" : " "}
          </span>
        );
      })}
    </div>
  );
});

export const PdfPage = memo(function PdfPage({
  meta,
  page,
  layout,
  rotation,
  languages,
  read,
  generation,
  query,
  onStatus,
  current,
}: Props & {
  layout: Placement;
  rotation: number;
  languages: string;
  read: boolean;
  generation: number;
  query: string;
  current: boolean;
  onStatus: (status: PageStatus) => void;
}) {
  const [retry, again] = useState(0);
  const { width, height, top, outerHeight, outerWidth } = layout;
  const target = Math.min(
    4096,
    Math.max(320, Math.ceil((width * Math.min(window.devicePixelRatio || 1, 2)) / 96) * 96),
  );
  const image = usePageRequest<{ image: string }>("pdfRender", meta, page, target, "", true, retry);
  const text = usePageRequest<TextLayer>(
    "pdfPage",
    meta,
    page,
    0,
    languages,
    read,
    retry + generation,
  );
  const method = text.value?.method;
  const confidence = text.value?.confidence;
  const detectedScript = text.value?.detectedScript;
  const error = image.error || text.error;
  useEffect(() => {
    if (!current) return;
    let message =
      method === "embedded"
        ? "Embedded text"
        : method === "blank"
          ? "No text found"
          : method === "mixed"
            ? "Embedded text + OCR"
            : method === "ocr"
              ? "OCR"
              : "Reading page…";
    if (confidence != null) message += ` · ${Math.round(confidence)}% confidence`;
    onStatus({
      message: error || message,
      error: !!error,
      pending: !error && !method && read,
      detectedScript,
    });
  }, [method, confidence, detectedScript, read, current, error, onStatus]);
  return (
    <div
      className="pdf-page-wrap"
      style={{ top, height: outerHeight, width: outerWidth }}
      data-page={page}
    >
      <div
        className="pdf-paper"
        style={{ width, height, transform: `translate(-50%,-50%) rotate(${rotation}deg)` }}
      >
        {image.value ? (
          <img
            alt={`PDF page ${page}`}
            draggable={false}
            src={`data:image/png;base64,${image.value.image}`}
          />
        ) : (
          !error && <span className="spinner" />
        )}
        {text.value && <Overlay layer={text.value} width={width} height={height} query={query} />}
      </div>
      {error && (
        <div className="pdf-page-error" role="alert">
          <AlertCircle size={15} />
          {error}
          <button className="rb-btn" type="button" onClick={() => again((i) => i + 1)}>
            <RotateCw size={14} />
            Retry
          </button>
        </div>
      )}
    </div>
  );
});
