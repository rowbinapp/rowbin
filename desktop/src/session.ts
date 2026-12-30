import { asError, type Meta, type OpenFile, pack, rpc, type Selection, unpack } from "./bridge";

export type Location = {
  part: number;
  column?: number;
  endPart?: number;
  sheet?: string;
  cell?: string;
  endCell?: string;
  quote: string;
  firstCharacter?: number;
  lastCharacter?: number;
};
export function locationCell(hit: Location) {
  if (hit.column != null) return { row: hit.part - 1, col: hit.column };
  const letters = (hit.cell ?? hit.quote.match(/\b([A-Z]+)\d+\s*=/)?.[1] ?? "A").replace(
    /\d+$/,
    "",
  );
  const col =
    Array.from(letters.toUpperCase()).reduce((n, s) => n * 26 + s.charCodeAt(0) - 64, 0) - 1;
  return { row: hit.part - 1, col: Math.max(0, col) };
}
export function locationEnd(hit: Location) {
  return hit.endCell
    ? locationCell({ ...hit, cell: hit.endCell, part: hit.endPart ?? hit.part })
    : locationCell(hit);
}
export interface EditorApi {
  commit?: () => void;
  reveal?: (hit: Location) => void | Promise<void>;
  snapshot: () => Promise<Uint8Array>;
  goToPage?: (page: number) => void;
  exportPdf?: () => void;
  exportDataset?: () => Promise<void>;
  ocr?: (range?: string) => void;
}
export interface EditorProps {
  doc: Session;
  active: boolean;
  save: () => void;
  report: (e: unknown) => void;
  inspect?: () => void;
  ask: () => void;
  chart?: () => void;
  calculation: (request: import("./Calculation").CalculationRequest) => void;
  change: (ops: unknown[]) => Promise<void>;
  ocrLanguages?: string;
  onOcrLanguages?: (next: string) => Promise<string>;
}

/** Keep the editor's initial input stable across React renders. An engine is
 * replaced only on reload, Save As or an applied external operation. */
let nextId = 0;
export class Session {
  readonly id = ++nextId;
  meta: Meta;
  initial: Uint8Array;
  private engine: EditorApi | null = null;
  private location?: Location;
  get editor() {
    return this.engine;
  }
  set editor(api: EditorApi | null) {
    this.engine = api;
    if (api && this.location) this.reveal(this.location);
  }
  reveal(hit: Location) {
    this.location = hit;
    queueMicrotask(() => {
      const editor = this.engine;
      if (!editor || this.location !== hit || !this.alive) return;
      this.location = undefined;
      if (editor.goToPage) editor.goToPage(hit.part);
      else if (editor.reveal)
        void Promise.resolve()
          .then(() => editor.reveal?.(hit))
          .catch((e) => {
            this.notice = asError(e);
            this.notify();
          });
    });
  }
  version = 0;
  written = 0;
  generation = 0;
  selection: Selection = {};
  languages?: string;
  datasetView?: { search: string; sql: string };
  pinned?: { area: Selection; version: number; generation: number };
  notice = "";
  readError = "";
  pending: Promise<void> = Promise.resolve();
  timer?: ReturnType<typeof setTimeout>;
  private alive = true;
  constructor(
    opened: OpenFile,
    private notify: () => void,
  ) {
    const { data, ...meta } = opened;
    this.meta = meta;
    this.initial = unpack(data);
  }
  get dirty() {
    return this.meta.dirty || this.version !== this.written;
  }
  get path() {
    return this.meta.path;
  }
  setSelection(s: Selection) {
    if (!this.alive || JSON.stringify(this.selection) === JSON.stringify(s)) return;
    this.selection = s;
    this.notify();
  }
  change = () => {
    if (!this.alive) return;
    this.version++;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush().catch(() => {}), 1100);
    this.notify();
  };
  revertUnflushed(baseline: number) {
    if (!this.alive || this.meta.dirty || this.written !== baseline) return false;
    clearTimeout(this.timer);
    this.version = baseline;
    this.notify();
    return true;
  }
  dispose() {
    this.alive = false;
    clearTimeout(this.timer);
    this.editor = null;
  }
  async flush(force = false) {
    clearTimeout(this.timer);
    const work = async () => {
      if (!this.alive || (!force && this.written === this.version)) return;
      if (!this.editor) {
        if (this.written === this.version) return;
        throw Error("Wait for the editor to finish loading.");
      }
      const next = this.version;
      const generation = this.generation;
      const path = this.path;
      const revision = this.meta.revision;
      const bytes = await this.editor.snapshot();
      if (!this.alive || this.generation !== generation || this.path !== path) return;
      if (force && next === this.written && this.version === next) return;
      const state = await rpc<Partial<Meta>>("draft", {
        path,
        revision,
        fileId: this.meta.fileId,
        base: this.meta.base,
        data: pack(bytes),
      });
      if (!this.alive || this.generation !== generation || this.path !== path) return;
      this.meta = { ...this.meta, ...state, size: bytes.length };
      this.written = next;
      this.notice = "";
      this.notify();
    };
    this.pending = this.pending.catch(() => {}).then(work);
    try {
      await this.pending;
    } catch (e) {
      this.notice = asError(e);
      this.notify();
      throw e;
    }
  }
  async settle() {
    if (this.meta.kind === "pdf" || this.meta.readOnly) return;
    await this.flush(true);
    for (let i = 0; i < 5 && this.version !== this.written; i++) await this.flush();
    if (this.version !== this.written) throw Error("Finish editing before continuing.");
  }
  replace(opened: OpenFile) {
    clearTimeout(this.timer);
    const { data, ...meta } = opened;
    if (this.meta?.path === meta.path) meta.fileId ??= this.meta.fileId;
    this.meta = meta;
    this.initial = unpack(data);
    this.editor = null;
    this.datasetView = undefined;
    this.selection = {};
    this.pinned = undefined;
    this.notice = "";
    this.readError = "";
    this.version = 0;
    this.written = 0;
    this.generation++;
    this.notify();
  }
  async save(to?: string, expected?: string, replaceOriginal = false) {
    try {
      await this.settle();
    } catch (e) {
      // A concurrent writer can invalidate our revision before the debounce.
      // In that case Save As recovers the in-memory copy and leaves their draft intact.
      if (!to || !this.editor || !asError(e).includes("Conflict")) throw e;
      const generation = this.generation;
      const version = this.version;
      const data = pack(await this.editor.snapshot());
      const created = await rpc<OpenFile>("create", { path: to, expected, data });
      if (!this.alive || generation !== this.generation) return;
      // Keep the mounted editor and any input that arrived during Save As.
      const { data: _bytes, ...meta } = created;
      this.meta = meta;
      this.written = version;
      this.notice = "";
      this.readError = "";
      this.notify();
      return;
    }
    const result = await rpc<Meta>("save", {
      path: this.path,
      fileId: this.meta.fileId,
      revision: this.meta.revision,
      to,
      expected,
      localVersion: this.meta.localVersion,
      replaceOriginal,
    });
    this.meta = result;
    this.notice = "";
    this.readError = "";
    this.notify();
  }
  async refresh() {
    const before = this.meta;
    const { path, revision: rev } = before;
    const generation = this.generation;
    const stat = await rpc<Meta>("stat", { path: this.path, fileId: before.fileId });
    if (!this.alive || this.meta !== before || this.path !== path || this.generation !== generation)
      return;
    if (this.readError) {
      this.readError = "";
      this.notify();
    }
    if (stat.revision !== rev) {
      if (this.version !== this.written) {
        this.notice = "Another editor has changed this file. Save a copy to keep your edits.";
        this.notify();
        return;
      }
      const next = await rpc<OpenFile>("open", { path: this.path });
      if (
        this.version === this.written &&
        this.meta === before &&
        this.alive &&
        this.path === path &&
        this.generation === generation
      )
        this.replace(next);
    } else if (
      stat.localVersion !== before.localVersion ||
      stat.conflict !== before.conflict ||
      stat.dirty !== before.dirty
    ) {
      this.meta = stat;
      this.notify();
    }
  }
}
