import Papa from "papaparse";
import { textCodec } from "../bridge";

export type Point = { r: number; c: number };
type Action = { run: () => void; revert: () => void };
export function detectDelimiter(raw: string) {
  const options = [",", ";", "\t", "|"];
  const counts = [0, 0, 0, 0];
  let quoted = false;
  for (const char of raw.slice(0, 16384)) {
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if (char === "\n" || char === "\r") break;
    const n = options.indexOf(char);
    if (n >= 0) counts[n]++;
  }
  return options[counts.indexOf(Math.max(...counts))];
}
function checkSize(height: number, width: number) {
  if (width > 16384 || height > 1048576 || height * width > 4_000_000)
    throw Error("The grid supports up to 4 million cells.");
}
export function infer(cells: string[]) {
  const data = cells.map((s) => s.trim()).filter(Boolean);
  if (!data.length) return "Empty";
  if (data.every((s) => /^(true|false|yes|no)$/i.test(s))) return "Boolean";
  if (data.every((s) => /^\d{4}-\d\d-\d\d(?:[T ].+)?$/.test(s) && Number.isFinite(Date.parse(s))))
    return "Date";
  if (data.every((s) => /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s))) return "Number";
  return "Text";
}

export class CsvData {
  private codec;
  readonly delimiter: string;
  private trailing: boolean;
  private undoStack: Action[] = [];
  private redoStack: Action[] = [];
  rows: string[][];
  width: number;
  revision = { types: new Map<number, string>() };
  constructor(
    input: Uint8Array,
    private change: () => void,
  ) {
    this.codec = textCodec(input);
    const { raw, eol } = this.codec;
    this.delimiter = detectDelimiter(raw);
    this.trailing = raw.endsWith(eol);
    const parsed = Papa.parse<string[]>(raw, {
      delimiter: this.delimiter,
      newline: eol,
      skipEmptyLines: false,
    });
    if (parsed.errors.length) throw Error(`CSV error · ${parsed.errors[0].message}`);
    if (this.trailing) parsed.data.pop();
    this.rows = parsed.data.length ? parsed.data : [[""]];
    this.width = this.rows.reduce((max, row) => Math.max(max, row.length), 1);
    checkSize(this.rows.length, this.width);
  }
  get(r: number, c: number) {
    return this.rows[r]?.[c] ?? "";
  }
  type(c: number) {
    return infer(this.rows.slice(1, 251).map((row) => row[c] ?? ""));
  }
  snapshot(input?: { cell: Point; value: string } | null) {
    // A recovery snapshot must include the live cell without growing undo
    // history, changing the filter, or making Escape commit a partial edit.
    let rows = this.rows;
    if (input && input.value !== this.get(input.cell.r, input.cell.c)) {
      const { r, c } = input.cell;
      rows = this.rows.slice();
      const row = rows[r].slice();
      while (row.length < c) row.push("");
      row[c] = input.value;
      rows[r] = row;
    }
    const content = Papa.unparse(rows, {
      delimiter: this.delimiter,
      newline: this.codec.eol,
      header: false,
    });
    return this.codec.encode(content + (this.trailing ? this.codec.eol : ""));
  }
  private notify() {
    this.revision = { types: new Map() };
    this.change();
  }
  get canUndo() {
    return !!this.undoStack.length;
  }
  get canRedo() {
    return !!this.redoStack.length;
  }
  private execute(run: () => void, revert: () => void) {
    run();
    this.undoStack.push({ run, revert });
    if (this.undoStack.length > 60) this.undoStack.shift();
    this.redoStack = [];
    this.notify();
  }
  undo() {
    const op = this.undoStack.pop();
    if (op) {
      op.revert();
      this.redoStack.push(op);
      this.notify();
    }
  }
  redo() {
    const op = this.redoStack.pop();
    if (op) {
      op.run();
      this.undoStack.push(op);
      this.notify();
    }
  }
  set({ r, c }: Point, block: string[][]) {
    if (!block.length) return;
    const width = block.reduce((max, row) => Math.max(max, c + row.length), this.width);
    const height = Math.max(this.rows.length, r + block.length);
    checkSize(height, width);
    if (
      block.length === 1 &&
      block[0].length === 1 &&
      block[0][0] === this.get(r, c) &&
      height === this.rows.length &&
      width === this.width
    )
      return;
    const oldSize = this.rows.length;
    const oldWidth = this.width;
    const original = this.rows.slice(r, r + block.length);
    this.execute(
      () => {
        while (this.rows.length < height) this.rows.push([]);
        for (let i = 0; i < block.length; i++) {
          const next = this.rows[r + i].slice();
          while (next.length < c) next.push("");
          for (let j = 0; j < block[i].length; j++) next[c + j] = block[i][j];
          this.rows[r + i] = next;
        }
        this.width = width;
      },
      () => {
        this.rows.length = oldSize;
        for (let i = 0; i < original.length; i++) this.rows[r + i] = original[i];
        this.width = oldWidth;
      },
    );
  }
  addRow() {
    this.set({ r: this.rows.length, c: 0 }, [Array(this.width).fill("")]);
  }
  addColumn() {
    const width = this.width;
    checkSize(this.rows.length, width + 1);
    const old = this.rows;
    this.execute(
      () => {
        this.rows = old.map((row, r) => {
          const copy = row.slice();
          while (copy.length < width) copy.push("");
          copy.push(r === 0 ? `Column ${width + 1}` : "");
          return copy;
        });
        this.width = width + 1;
      },
      () => {
        this.rows = old;
        this.width = width;
      },
    );
  }
  removeRow(r: number) {
    if (r < 1 || r >= this.rows.length) return;
    const row = this.rows[r];
    this.execute(
      () => this.rows.splice(r, 1),
      () => this.rows.splice(r, 0, row),
    );
  }
  removeColumn(c: number) {
    if (this.width === 1) return;
    const old = this.rows;
    const width = this.width;
    this.execute(
      () => {
        this.rows = old.map((row) => row.filter((_, i) => i !== c));
        this.width = width - 1;
      },
      () => {
        this.rows = old;
        this.width = width;
      },
    );
  }
  sort(c: number, descending: boolean) {
    if (this.rows.length < 3) return;
    const old = this.rows;
    const numeric = this.type(c) === "Number";
    const compare = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    const sorted = old.slice(1).sort((a, b) => {
      const x = a[c] ?? "",
        y = b[c] ?? "";
      if (!x || !y) return Number(!x) - Number(!y);
      return (descending ? -1 : 1) * (numeric ? Number(x) - Number(y) : compare.compare(x, y));
    });
    this.execute(
      () => {
        this.rows = [old[0], ...sorted];
      },
      () => {
        this.rows = old;
      },
    );
  }
}
