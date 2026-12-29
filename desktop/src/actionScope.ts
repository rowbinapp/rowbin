import { type Job, type JobSource, type Meta, rpc, type Selection } from "./bridge";
import type { Project, RegisterOptions } from "./projects/model";
import type { Session } from "./session";
import type { Workbench } from "./workbench";

export type Intent =
  | "ask"
  | "summarize"
  | "transform"
  | "extract"
  | "compare"
  | "enrich"
  | "chart"
  | "summary"
  | "view"
  | "ocr"
  | "sql";
export interface ActionRequest {
  files: CapturedFile[];
  project?: Project;
  view?: string;
  register?: RegisterOptions;
  intent?: Intent;
  prompt?: string;
  previous?: Job["request"];
  recallNotice?: string;
}

const changed = (doc: Session) =>
  Error(`${doc.meta.name} changed. Open Actions again to use the current version.`);

// A dialog can take focus from an editor and clear the selection. Capture the
// visible scope synchronously. Only serialize files explicitly included later.
export function capture(doc: Session, previous?: JobSource) {
  const { version, generation, path, meta, pinned, languages } = doc;
  const area: Selection = previous
    ? {
        sheet: previous.sheet,
        range: previous.range,
        text: previous.selection,
        line: previous.line,
        character: previous.character,
      }
    : { ...(pinned?.area ?? doc.selection) };
  let revision = previous?.revision ?? (version === doc.written ? meta.revision : undefined);
  const isTable = meta.kind === "csv" || meta.kind === "xlsx" || meta.kind === "parquet";
  const useSelection =
    !!(area.text || area.range) && (!!previous || !!pinned || !isTable || area.range !== "A1");
  function check() {
    if (
      doc.path !== path ||
      doc.generation !== generation ||
      doc.version !== version ||
      (revision !== undefined && revision !== doc.meta.revision) ||
      doc.meta.conflict ||
      doc.readError
    )
      throw changed(doc);
  }
  async function source(selected: boolean): Promise<JobSource> {
    check();
    if (
      selected &&
      !previous &&
      pinned &&
      (pinned.version !== version || pinned.generation !== generation)
    )
      throw Error("The pinned selection changed. Choose the selection again.");
    if (meta.kind === "xlsx" && !area.sheet)
      throw Error("Wait for the worksheet to load, then reopen Actions.");
    await doc.settle();
    check();
    revision = doc.meta.revision;
    return {
      path,
      revision,
      sheet: area.sheet,
      range: selected ? area.range : undefined,
      selection: selected ? area.text : undefined,
      line: selected ? area.line : undefined,
      character: selected ? area.character : undefined,
      languages: previous?.languages ?? languages,
    };
  }
  return { doc, area, useSelection, source, check };
}
export type CapturedFile = ReturnType<typeof capture>;

export function launch(wb: Workbench, intent?: Intent, prompt?: string) {
  wb.active?.editor?.commit?.();
  const doc = wb.active;
  const project = wb.projects.active;
  const files = doc ? [doc, ...wb.tabs.filter((d) => d !== doc)].map((d) => capture(d)) : [];
  const view =
    project && wb.projects.page === "register" && wb.projects.view !== "all"
      ? wb.projects.view
      : undefined;
  const register =
    project && wb.projects.page === "register" ? wb.projects.registerOptions : undefined;
  if (project && wb.projects.draft) {
    void wb.run(async () => {
      await wb.projects.flush();
      if (wb.projects.active?.id !== project.id) throw Error("Open the project again.");
      wb.actions = { files, project: wb.projects.active, view, register, intent, prompt };
    });
  } else {
    wb.actions = { files, project, view, register, intent, prompt };
    wb.notify();
  }
}

export function checkProject(wb: Workbench, request: ActionRequest) {
  const { project, view } = request;
  if (!project) return;
  const active = wb.projects.active;
  if (
    active?.id !== project.id ||
    project.version !== active.version ||
    project.epoch !== active.epoch ||
    (view && !project.layout.views.some((v) => v.id === view))
  )
    throw Error("Project changed. Open Actions again.");
  return { project: project.id, projectVersion: project.version, epoch: project.epoch, view };
}
export function repeatable(req: Job["request"]) {
  if (req.origin || req.share || req.external || req.shareTool) return false;
  if (req.project) {
    // Legacy batch/filter requests may cover a smaller subset than a view.
    return (
      req.mode === "projectChat" ||
      (["projectEnrich", "projectExtract"].includes(req.mode) &&
        !!req.intent &&
        req.projectVersion !== undefined &&
        req.epoch !== undefined)
    );
  }
  return !!req.sources?.length && ["ask", "enrich"].includes(req.mode);
}

// Fetch fresh metadata without replaying the original tool calls, history,
// approvals or credentials. The user reviews a new form before submission.
export async function repeat(wb: Workbench, previous: Job["request"]) {
  if (!repeatable(previous)) return;
  const mode = previous.mode;
  const intent = (previous.intent ??
    (mode === "enrich" || mode === "projectEnrich"
      ? "enrich"
      : mode === "projectExtract"
        ? "extract"
        : "ask")) as Intent;
  let prompt = previous.prompt;
  let recallNotice: string | undefined;
  // Project requests historically stored the expanded text inline. Older
  // file requests kept only a name. Never attach either as a hidden prompt.
  if (previous.skill && !previous.project) {
    const extra =
      previous.skillInstructions ??
      (await rpc<string>("templates", { action: "legacy", name: previous.skill }).catch(
        () => undefined,
      ));
    if (extra) prompt = [prompt, extra].filter(Boolean).join("\n\n");
    if (!previous.skillInstructions)
      recallNotice = extra
        ? "This older action saved a name only. Review the current instructions before running."
        : "The older instructions are unavailable. Review the remaining task before running.";
  }
  const base = { intent, prompt, previous, recallNotice };
  await wb.setup();
  if (previous.project) {
    const view = previous.view === "all" ? undefined : previous.view;
    await wb.projects.navigate(previous.project, view ? "register" : "overview", view);
    const project = wb.projects.active;
    if (
      project?.id !== previous.project ||
      (view && !project.layout.views.some((v) => v.id === view)) ||
      (previous.projectVersion != null && previous.projectVersion !== project.version) ||
      (previous.epoch != null && previous.epoch !== project.epoch)
    ) {
      throw Error("Project or view changed. Start a new action to use current records.");
    }
    wb.actions = { ...base, project, files: [], view };
  } else {
    const originals = previous.sources ?? [];
    await wb.open([...originals.slice(1), originals[0]].map((s) => s.path));
    const files = await Promise.all(
      originals.map(async (source) => {
        const doc = wb.tabs.find((d) => d.path === source.path);
        if (!doc) throw Error("Reopen all original files to repeat this request.");
        const live = await rpc<Meta>("stat", { path: doc.path });
        if (live.conflict || live.revision !== source.revision || doc.version !== doc.written)
          throw changed(doc);
        const file = capture(doc, source);
        file.check();
        return file;
      }),
    );
    if (files[0].doc !== wb.active) throw Error("Open the original file to repeat this request.");
    wb.actions = {
      ...base,
      files: [
        ...files,
        ...wb.tabs.filter((d) => !files.some((f) => f.doc === d)).map((d) => capture(d)),
      ],
    };
  }
  wb.notify();
}
