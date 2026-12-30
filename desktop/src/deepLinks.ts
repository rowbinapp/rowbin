import { type ActionRequest, checkProject } from "./actionScope";
import { asError, copyText, rpc } from "./bridge";
import type { RegisterOptions } from "./projects/model";
import type { Location } from "./session";
import type { Workbench } from "./workbench";

type Target = {
  file?: string;
  field?: string;
  datasetRow?: number;
  column?: number;
  kind: "record" | "file" | "review" | "activity" | "chart" | "project" | "changeset";
  id: string;
  project?: string;
  view?: string;
  registerOptions?: RegisterOptions;
  path: string;
  sheet?: string;
  range?: string;
  page?: number;
  revision?: string;
  firstCharacter?: number;
  lastCharacter?: number;
};

export async function copyLink(wb: Workbench, target: Record<string, unknown>) {
  const { appLink } = await rpc<{ appLink: string }>("link", target);
  await copyText(appLink);
  wb.say("Link copied for this Rowbin workspace");
}
export async function copyScope(wb: Workbench, req: ActionRequest, selection: boolean) {
  const scope = checkProject(wb, req);
  if (scope) {
    await copyLink(wb, {
      kind: "project",
      id: scope.project,
      view: selection ? (scope.view ?? "all") : undefined,
      registerOptions: selection ? req.register : undefined,
    });
  } else {
    const file = req.files[0];
    const source = await file.source(selection);
    if (!selection) source.sheet = undefined;
    if (file.doc.meta.kind === "pdf") source.selection = undefined;
    await copyLink(wb, { kind: "file", ...source });
  }
  if (wb.actions === req) wb.dismissActions();
}

function location(t: Target): Location | undefined {
  if (t.datasetRow) return { part: t.datasetRow, quote: "", column: t.column };
  if (!t.range && !t.sheet && !t.page) return;
  const [cell, last] = t.range?.split(":") ?? [];
  const row = (s?: string) => Number(s?.replace(/^[A-Z]+/, "") || 1);
  const table = !!cell && /^[A-Z]/.test(cell);
  return {
    part: t.page ?? row(cell),
    endPart: last ? row(last) : undefined,
    cell: table ? cell : undefined,
    endCell: table ? last : undefined,
    sheet: t.sheet,
    firstCharacter: t.firstCharacter,
    lastCharacter: t.lastCharacter,
    quote: "",
  };
}
async function follow(wb: Workbench, url: string) {
  const t = await rpc<Target>("resolveLink", { url });
  switch (t.kind) {
    case "file": {
      await wb.projects.flush();
      await wb.open([t.path]);
      const doc = wb.active;
      if (!doc || doc.path !== t.path) throw Error("This document could not be opened.");
      if (
        t.revision &&
        (doc.version !== doc.written || doc.meta.revision !== t.revision || doc.meta.conflict)
      )
        throw Error("The selection changed. Check your local edits before opening it again.");
      const hit = location(t);
      if (hit) {
        doc.pinned = undefined;
        doc.reveal(hit);
      }
      break;
    }
    case "changeset":
      wb.fileTools.show({ type: "changeset", id: t.id });
      break;
    case "chart":
      wb.openChart({ id: t.id });
      break;
    case "activity":
      wb.openActivity(t.id);
      break;
    case "review": {
      if (t.project) await wb.projects.showPlan(t.project, t.id);
      else {
        await wb.inbox();
        const item = wb.pending.find((v) => v.id === t.id);
        if (!item) throw Error("This suggestion was already handled.");
        wb.linkedReview = item;
        wb.notify();
      }
      break;
    }
    case "record":
      if (!t.file) throw Error("Record unavailable.");
      if (wb.projects.active?.id !== t.id) await wb.projects.navigate(t.id, "register");
      if (wb.projects.active?.id !== t.id) throw Error("Project changed.");
      wb.projects.open({ type: "record", file: t.file, field: t.field });
      break;
    case "project":
      await wb.projects.navigate(t.id, t.view ? "register" : "overview", t.view, t.registerOptions);
      break;
  }
}

export async function navigateLink(wb: Workbench, url: string) {
  try {
    await follow(wb, url.trim());
  } catch (e) {
    const choice = await wb.decide("Link unavailable", asError(e), ["Close", "Search documents"]);
    if (choice === "Search documents") wb.projects.open({ type: "search" });
  }
}
