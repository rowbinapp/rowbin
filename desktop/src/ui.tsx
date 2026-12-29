import {
  FileCode2,
  FileScan,
  FileSpreadsheet,
  FileText,
  type LucideIcon,
  NotepadText,
  Table2,
  X,
} from "lucide-react";
import { Component, type ReactNode, useEffect, useId, useRef } from "react";
import type { Kind } from "./bridge";

export const names: Record<Kind, string> = {
  parquet: "Parquet dataset",
  pdf: "PDF",
  docx: "Document",
  xlsx: "Workbook",
  md: "Markdown",
  txt: "Plain text",
  csv: "CSV table",
};
const icons: Record<Kind, LucideIcon> = {
  parquet: Table2,
  pdf: FileScan,
  docx: FileText,
  xlsx: FileSpreadsheet,
  md: FileCode2,
  txt: NotepadText,
  csv: Table2,
};
export const kinds = Object.keys(names).filter((k) => k !== "pdf" && k !== "parquet") as Kind[];
export function FileIcon({ kind, size = 16 }: { kind: Kind; size?: number }) {
  const Icon = icons[kind];
  return <Icon className={`file-icon ${kind}`} size={size} aria-hidden="true" />;
}
export function IconButton({
  icon: Icon,
  label,
  onClick,
  pressed,
  disabled = false,
  className = "",
}: {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  pressed?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={`rb-icon ${className}`}
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon size={16} aria-hidden="true" />
    </button>
  );
}
export function Modal({
  children,
  title,
  close,
  wide = false,
  leading,
}: {
  children: ReactNode;
  title: string;
  close: () => void;
  wide?: boolean;
  leading?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const el = ref.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  return (
    <dialog
      className={`rb-modal ${wide ? "wide" : ""}`}
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      aria-labelledby={id}
    >
      <header className="rb-row">
        {leading}
        <h2 id={id}>{title}</h2>
        <IconButton icon={X} label="Close dialog" onClick={close} />
      </header>
      {children}
    </dialog>
  );
}
export function Loader({ message = "Opening file…" }: { message?: string }) {
  return (
    <div className="rb-loading" role="status">
      <span className="spinner" />
      {message}
    </div>
  );
}
export class Boundary extends Component<
  { children: ReactNode; reset?: () => void },
  { message?: string }
> {
  state = { message: "" };
  static getDerivedStateFromError(error: unknown) {
    return { message: String(error) };
  }
  render() {
    if (this.state.message)
      return (
        <div className="rb-failure">
          <h2>Couldn’t load this view</h2>
          <p>{this.state.message}</p>
          {this.props.reset && (
            <button type="button" className="rb-btn" onClick={this.props.reset}>
              Reload
            </button>
          )}
        </div>
      );
    return this.props.children;
  }
}
export function formatBytes(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}
