import { useEffect, useState } from "react";
import { asError, type Kind, rpc } from "../bridge";
import type { Workbench } from "../workbench";

export type Page = "files" | "home" | "inbox" | "overview" | "documents" | "register" | "review";
export type FieldType = "text" | "number" | "date" | "currency" | "checkbox" | "select" | "link";
export type Value = string | number | boolean | null;
export const workflowChange = {
  matched: "Spreadsheet match",
  retry: "Previously skipped",
  new: "New",
  changed: "Changed",
};
export interface Field {
  id: string;
  label: string;
  type: FieldType;
  instruction?: string;
  currencyCode?: string;
  currencyField?: string;
  options?: string[];
  lookup?: { file: string; sheet: string; field: string; key: string; display: string };
}
export interface Filter {
  field: string;
  op: string;
  value?: Value;
}
export interface RegisterOptions {
  filter?: string;
  kind?: string;
  sort?: string;
  desc?: boolean;
}
export interface View {
  id: string;
  name: string;
  filters?: Filter[];
  group?: string;
  sort?: string;
  desc?: boolean;
  hidden?: string[];
}
export interface Block {
  id: string;
  type:
    | "text"
    | "heading"
    | "todo"
    | "document"
    | "record"
    | "view"
    | "chart"
    | "savedChart"
    | "summary";
  chartId?: string;
  text?: string;
  file?: string;
  view?: string;
  checked?: boolean;
  group?: string;
  value?: string;
}
export interface Layout {
  blocks: Block[];
  fields: Field[];
  views: View[];
  languages: string;
}
export interface Summary {
  id: string;
  name: string;
  files: number;
  errors: number;
  review: number;
  changed: number;
  plans: number;
  version: number;
  epoch: number;
  paused: boolean;
  state: string;
  progress: number;
  total: number;
  scanned: number;
  message?: string;
}
export interface Project extends Summary {
  layout: Layout;
  roots: string[];
  ignored: string[];
  pending: {
    id: string;
    kind: string;
    title: string;
    documents?: number;
    created: number;
    runVersion?: number;
  }[];
}
export interface Evidence {
  file: string;
  revision: string;
  part: number;
  location: string;
  quote: string;
  cell?: string;
  keyCell?: string;
  sheet?: string;
  method: string;
  confidence?: number | null;
}
export interface Hit extends Evidence {
  project: string;
  projectName: string;
  path: string;
  name: string;
  kind: Kind;
}
export interface Candidate {
  state: "verified" | "missing" | "unsupported" | "ambiguous";
  run: string;
  value: Value;
  revision: string;
  evidence?: Evidence;
  provider?: string;
  model?: string;
  reason?: string;
  partial?: boolean;
}
export interface Cell {
  state: Candidate["state"] | "stale" | "manual" | "accepted" | "empty";
  value: Value;
  accepted: Candidate | null;
  proposed: Candidate | null;
  manual: { value: Value; revision: string } | null;
}
export interface RecordRow {
  id: string;
  path: string;
  name: string;
  state: string;
  kind: Kind;
  revision: string;
  status: string;
  count: number;
  cells: Record<string, Cell>;
  updated: number;
  error: string | null;
  reference: boolean;
}
export interface Rows {
  sums?: Record<string, Record<string, number>>;
  pendingSums?: Record<string, Record<string, number>>;
  pending?: number;
  count?: number;
  items: RecordRow[];
  total: number;
  offset: number;
  fields: Field[];
  view: View;
  epoch: number;
  version: number;
}
export interface Preview {
  file: string;
  name: string;
  revision: string;
  values: Record<string, Candidate>;
  before: Record<string, Value>;
  partial: boolean;
}
export interface Plan {
  plan: string;
  selectionSql?: string;
  enrich?: boolean;
  title: string;
  kind: "view" | "page" | "extract";
  origin?: string;
  provider?: string;
  model?: string;
  fields: Field[];
  change: View | Block[];
  preview: Preview[];
  files: { id: string; name: string; revision: string }[];
  prompt: string;
}
export interface Passage extends Evidence {
  body: string;
  path: string;
  name: string;
  kind: Kind;
}
type Dialog =
  | { type: "create"; starter?: "invoices" }
  | { type: "settings" | "history" }
  | { type: "workflows"; create?: boolean }
  | { type: "search"; project?: string }
  | { type: "record"; file: string; field?: string; files?: string[] }
  | { type: "view"; view: View; edit?: boolean }
  | { type: "field"; field?: Field }
  | {
      type: "extract";
      files?: string[];
      view?: string;
      changedOnly?: boolean;
      prompt?: string;
      fields?: Field[];
      previous?: Plan;
    }
  | { type: "job"; id: string }
  | { type: "plan"; id: string };
export const fieldTypes: Record<FieldType, string> = {
  text: "Text",
  number: "Number",
  currency: "Currency",
  date: "Date",
  checkbox: "Checkbox",
  select: "Select",
  link: "Linked record",
};
export const filterOperators: Record<string, string> = {
  is: "is",
  not: "is not",
  contains: "contains",
  empty: "is empty",
  filled: "is filled",
  gt: "greater than",
  lt: "less than",
  gte: "at least",
  lte: "at most",
  unverified: "is unverified",
};
export const all: View = { id: "all", name: "All records" };
export const columns = (fields: Field[]) => [
  { id: "document", label: "Document" },
  { id: "status", label: "Status" },
  { id: "kind", label: "Type" },
  ...fields,
];
export const display = (value: Value | undefined) =>
  value === null || value === undefined
    ? ""
    : typeof value === "boolean"
      ? value
        ? "Yes"
        : "No"
      : String(value);
export const projectCall = <T>(action: string, body: Record<string, unknown> = {}) =>
  rpc<T>("project", { ...body, action });

// Key requests by their full scope to keep a late response from one
// project, document or selection from appearing in another.
export function useProjectData<T>(
  action: string,
  params: Record<string, unknown>,
  revision = 0,
  delay = 0,
) {
  const key = JSON.stringify({ action, params });
  const [last, set] = useState<{ data?: T; error?: string; key: string; revision: number }>();
  useEffect(() => {
    if (!action) return;
    let active = true;
    const timer = setTimeout(() => {
      void projectCall<T>(action, JSON.parse(key).params).then(
        (data) => {
          if (active) set({ data, key, revision });
        },
        (e) => {
          if (active) set({ error: asError(e), key, revision });
        },
      );
    }, delay);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [key, action, revision, delay]);
  // Mutations can return the same page with updated values and a new version.
  // Accept that response only while this exact request is still open.
  const replace = (data: T) =>
    set((prior) =>
      prior?.key === key && prior.revision === revision ? { data, key, revision } : prior,
    );
  const current = action && last?.key === key ? last : { data: undefined, error: undefined };
  return { ...current, replace };
}

export class ProjectSpace {
  list: Summary[] = [];
  current?: Project;
  page: Page = "home";
  view = "all";
  registerOptions: RegisterOptions = {};
  setRegisterOptions = (change: RegisterOptions) => {
    this.registerOptions = { ...this.registerOptions, ...change };
    this.wb.notify();
  };
  modal?: Dialog;
  evidence?: { project: string; hit: Evidence };
  draft?: Block[];
  conflict = "";
  private typing?: ReturnType<typeof setTimeout>;
  private saving?: Promise<void>;
  private seq = 0;
  private recentRefresh = 0;
  constructor(readonly wb: Workbench) {}
  get active() {
    return !this.wb.active && this.page !== "home" && this.page !== "inbox"
      ? this.current
      : undefined;
  }
  get count() {
    return this.list.reduce((n, p) => n + p.review, 0);
  }
  get activeView() {
    return this.current?.layout.views.find((v) => v.id === this.view) ?? all;
  }
  get blocks() {
    return this.draft ?? this.current?.layout.blocks ?? [];
  }
  open = (modal?: Dialog) => {
    this.modal = modal;
    this.wb.notify();
  };
  close = () => this.open();
  showEvidence = (project: string, hit: Evidence) => {
    this.evidence = { project, hit };
    this.wb.notify();
  };
  closeEvidence = () => {
    this.evidence = undefined;
    this.wb.notify();
  };
  call = <T>(action: string, params: Record<string, unknown> = {}) => {
    const project = this.current?.id;
    if (!project) throw Error("Open a project first.");
    return projectCall<T>(action, { ...params, project });
  };
  private install(p: Project) {
    this.current = p;
    if (!p.layout.views.some((v) => v.id === this.view)) this.view = "all";
    const found = this.list.find((entry) => entry.id === p.id);
    if (!found) this.list = [...this.list, p];
    else this.list = this.list.map((entry) => (entry.id === p.id ? p : entry));
    this.wb.notify();
  }
  refresh = async (force = false) => {
    const request = ++this.recentRefresh;
    const items = await projectCall<Summary[]>("list");
    if (request !== this.recentRefresh) return;
    const project = this.current;
    const summary = items.find((p) => p.id === project?.id);
    // Ignore the periodic scan timestamp when nothing changed.
    const stamp = (s: Summary) =>
      [s.id, s.state, s.version, s.epoch, s.progress, s.total, s.message].join("/");
    const changed = items.map(stamp).join() !== this.list.map(stamp).join();
    if (changed) {
      this.list = items;
      this.wb.notify();
    }
    if (!project || this.draft || this.saving) return;
    if (!summary) {
      this.current = undefined;
      this.page = "home";
      this.modal = undefined;
      this.wb.notify();
    } else if (force || stamp(project) !== stamp(summary)) {
      const updated = await projectCall<Project>("get", { project: project.id });
      if (request === this.recentRefresh && this.current === project && !this.draft)
        this.install(updated);
    }
  };
  navigate = async (
    id: string,
    page: Page = "overview",
    view = "all",
    options: RegisterOptions = {},
  ) => {
    const seq = ++this.seq;
    await this.flush();
    let next = id ? await projectCall<Project>("get", { project: id }) : undefined;
    if (seq !== this.seq) return;
    // An edit while the next page was loading still belongs to the old
    // project. Finish that write before changing the current project.
    if (this.draft || this.saving) {
      await this.flush();
      if (seq !== this.seq) return;
      if (id && this.current?.id === id) next = this.current;
    }
    this.recentRefresh++;
    this.wb.select(null);
    this.modal = undefined;
    this.evidence = undefined;
    this.current = next;
    this.page = page;
    this.view = view;
    this.registerOptions = options;
    if (next) {
      this.install(next);
    } else this.wb.notify();
  };
  get landingPage(): Page {
    if (!this.wb.features.register) return "documents";
    return this.wb.workspace.format === "invoices" ? "register" : "overview";
  }
  go = async (id: string, page: Page = this.landingPage, view = "all") => {
    // Actions can open on the next keystroke. Apply a known view immediately
    // so the task uses the scope the user just selected.
    const project = this.active;
    if (
      page === "register" &&
      this.page === page &&
      project?.id === id &&
      !this.draft &&
      !this.saving &&
      (view === "all" || project.layout.views.some((v) => v.id === view))
    ) {
      this.seq++;
      this.view = view;
      this.registerOptions = {};
      this.evidence = undefined;
      this.close();
      return;
    }
    await this.wb.run(() => this.navigate(id, page, view));
  };
  home = () => this.go("", "home");
  inbox = () => this.go("", "inbox");
  showPlan = (project: string, id: string) =>
    this.wb.run(async () => {
      if (this.active?.id !== project) await this.navigate(project, "review");
      if (this.active?.id !== project) return;
      if (!this.active.pending.some((item) => item.id === id)) {
        await this.flush();
        if (this.active?.id !== project) return;
        await this.refresh(true);
      }
      if (this.active?.id !== project) return;
      if (!this.active?.pending.some((item) => item.id === id)) {
        this.wb.say("This suggestion has already been handled.");
        return;
      }
      this.open({ type: "plan", id });
    });
  openFile = async (path: string, revision?: string, hit?: Evidence) => {
    await this.flush();
    if (hit && this.evidence)
      await projectCall("passage", { ...hit, project: this.evidence.project });
    this.modal = undefined;
    this.evidence = undefined;
    await this.wb.open([path]);
    const doc = this.wb.active;
    if (!doc || doc.path !== path) return;
    if (revision && (revision !== doc.meta.revision || doc.dirty))
      throw Error("This file has changed. Refresh the index to follow this evidence.");
    if (hit?.part) doc.reveal(hit);
  };
  addChart = async (project: string, chartId: string) => {
    await this.navigate(project, "overview");
    if (this.active?.id !== project) throw Error("Open the source project to add this chart.");
    if (this.blocks.some((block) => block.chartId === chartId))
      throw Error("This chart is already on the overview.");
    this.edit([...this.blocks, { id: crypto.randomUUID(), type: "savedChart", chartId }]);
    await this.flush();
    this.wb.say("Chart added to overview");
  };
  edit = (blocks: Block[]) => {
    this.draft = blocks;
    this.wb.notify();
    clearTimeout(this.typing);
    this.typing = setTimeout(() => void this.flush().catch(this.wb.report), 420);
  };
  flush = async (): Promise<void> => {
    clearTimeout(this.typing);
    if (this.saving) return this.saving;
    if (!this.draft || !this.current) return;
    if (this.conflict) {
      this.showConflict();
      throw Error(this.conflict);
    }
    const write = async () => {
      while (this.draft && this.current) {
        const blocks = this.draft;
        const prior = this.current;
        try {
          const next = await this.call<Project>("layout", { blocks, version: prior.version });
          if (this.draft === blocks) this.draft = undefined;
          this.install(next);
        } catch (e) {
          if (asError(e).includes("Conflict")) {
            const updated = await this.call<Project>("get");
            this.install(updated);
            if (JSON.stringify(prior.layout.blocks) === JSON.stringify(updated.layout.blocks))
              continue;
            this.conflict =
              "The overview changed elsewhere. Keep your draft or reload the saved page.";
            this.showConflict();
          }
          throw e;
        }
      }
    };
    this.saving = write().finally(() => {
      this.saving = undefined;
    });
    return this.saving;
  };
  private showConflict() {
    this.wb.select(null);
    this.page = "overview";
    this.modal = undefined;
    this.evidence = undefined;
    this.wb.notify();
  }
  resolve = async (keep: boolean) => {
    this.conflict = "";
    if (keep) await this.flush();
    else this.draft = undefined;
    this.wb.notify();
  };
  layout = async (change: Partial<Layout>) => {
    const id = this.current?.id;
    await this.flush();
    if (!this.current || id !== this.current.id) throw Error("Project closed.");
    const next = await this.call<Project>("layout", { version: this.current.version, ...change });
    if (this.current?.id === id) this.install(next);
    return next;
  };
  status = async (action: string, params: Record<string, unknown> = {}) => {
    await this.call(action, params);
    await this.refresh(true);
  };
  run = (action: string, args: Record<string, unknown> = {}) =>
    this.wb.run(() => this.status(action, args));
}
