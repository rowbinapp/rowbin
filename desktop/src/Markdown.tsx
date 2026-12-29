import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

// Documents and model responses are untrusted. Do not load remote media or
// let an arbitrary link navigate the webview with access to native commands.
export const Markdown = memo(function Markdown({
  text,
  pageAction,
  reference,
}: {
  text: string;
  reference?: (file: string, kind: "document" | "record") => void;
  pageAction?: (index: number, page: number) => (() => void) | undefined;
}) {
  const content = pageAction
    ? text.replace(/\[(\d+),\s*(?:page|p\.?)\s*(\d+)\](?!\()/gi, "[$1, page $2](#rb-page-$1-$2)")
    : text;
  return (
    <div className="rb-markdown">
      <ReactMarkdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ children, href }) => {
            const link = href?.match(/^#rb-ref-(record|document)-([a-z0-9_-]+)$/i);
            if (reference && link)
              return (
                <button
                  type="button"
                  className="project-mention"
                  onClick={() => reference(link[2], link[1] === "record" ? "record" : "document")}
                >
                  {children}
                </button>
              );
            const target = href?.match(/^#rb-page-(\d+)-(\d+)$/);
            if (pageAction && target) {
              const follow = pageAction(+target[1], +target[2]);
              const label = `[${target[1]}, page ${target[2]}]`;
              if (!follow)
                return (
                  <span className="muted" title="No matching PDF page in the selected sources">
                    {label} · Unverified page
                  </span>
                );
              return (
                <button type="button" className="link" onClick={follow}>
                  {label}
                </button>
              );
            }
            return (
              <span className="doc-link" title={href}>
                {children}
                {href && <span className="link-target"> ({href})</span>}
              </span>
            );
          },
          img: ({ alt }) => <span className="muted">[Image{alt ? ` · ${alt}` : ""}]</span>,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
