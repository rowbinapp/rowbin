import { useEffect, useState } from "react";
import type { ActionRequest, Intent } from "./actionScope";
import { asError, rpc } from "./bridge";
import type { Workbench } from "./workbench";

export const contexts = {
  table: "Tables and workbooks",
  document: "Documents and text",
  pdf: "PDFs",
  project: "Projects",
  any: "Any context",
};
export type TemplateContext = keyof typeof contexts;
export type TemplateAction = Exclude<Intent, "sql" | "ocr"> | "any";
export type Template = {
  name: string;
  description?: string;
  action: TemplateAction;
  context: TemplateContext;
  enabled: boolean;
  instructions: string;
  fields?: string[];
};
export const actionNames: Record<TemplateAction, string> = {
  ask: "Ask",
  compare: "Compare",
  extract: "Extract",
  transform: "Transform",
  enrich: "Enrich",
  summarize: "Summarize",
  summary: "Generate summary",
  view: "Create view",
  chart: "Chart suggestion",
  any: "Any action",
};
export const byContext: Record<TemplateContext, TemplateAction[]> = {
  any: ["any"],
  table: ["ask", "enrich", "transform", "compare", "chart"],
  document: ["ask", "summarize", "transform", "extract", "compare"],
  pdf: ["ask", "summarize", "extract", "compare"],
  project: ["ask", "extract", "enrich", "summary", "view", "chart"],
};
export function contextFor(request: ActionRequest): TemplateContext {
  if (request.project) return "project";
  const kind = request.files[0]?.doc.meta.kind;
  if (kind === "pdf") return "pdf";
  return kind === "csv" || kind === "xlsx" || kind === "parquet" ? "table" : "document";
}
export function hasFields(t: Template) {
  return t.action === "enrich" || (t.context === "project" && t.action === "extract");
}
export function fieldNames(text: string) {
  return text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}
export function matches(t: Template, q: string) {
  const search = q.trim().toLowerCase();
  return [
    t.name,
    t.description,
    actionNames[t.action],
    contexts[t.context],
    t.instructions,
    t.fields?.join(" "),
  ].some((v) => v?.toLowerCase().includes(search));
}
function update(wb: Workbench, templates: Template[]) {
  if (wb.settings) wb.settings = { ...wb.settings, templates };
  wb.notify();
}
const readList = () => rpc<Template[]>("templates", { action: "all" });

// A CLI edit doesn't need to move window focus. Refresh each time the
// library opens, while keeping the editor's original snapshot for saving.
export function useTemplates(wb: Workbench) {
  const [loading, wait] = useState(true);
  const [error, fail] = useState("");
  useEffect(() => {
    let active = true;
    void readList().then(
      (list) => {
        if (active) {
          update(wb, list);
          wait(false);
        }
      },
      (e) => {
        if (active) {
          fail(asError(e));
          wait(false);
        }
      },
    );
    return () => {
      active = false;
    };
  }, [wb]);
  return { list: loading || error ? [] : (wb.settings?.templates ?? []), loading, error };
}
export async function saveList(wb: Workbench, previous: Template[], value: Template[]) {
  try {
    update(wb, await rpc<Template[]>("setSettings", { name: "templates", previous, value }));
  } catch (e) {
    // Keep the draft intact. Back will show the current list after a conflict.
    await readList().then(
      (list) => update(wb, list),
      () => {},
    );
    throw e;
  }
}
export const starters = [
  {
    label: "Check data quality",
    instructions:
      "Check for missing values, duplicates and inconsistent formats. Give counts, percentages and example rows for each issue. Leave the data unchanged.",
  },
  {
    label: "Suggest fields",
    instructions:
      "Suggest useful new fields for this table. Explain what each would tell me, its type and the evidence needed to fill it. Leave the data unchanged.",
  },
];
