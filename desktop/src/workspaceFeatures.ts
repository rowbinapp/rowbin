export const tools = {
  invoices: ["Invoice starter", "Offer an invoice register in New project."],
  register: ["Register tools", "Extract fields and organize project records."],
  spreadsheets: ["Spreadsheet creation", "Show new workbook and CSV shortcuts."],
  charts: ["Charts", "Create charts and browse the chart library."],
  sql: ["SQL editor", "Query files and project records locally."],
} as const;
export type Tool = keyof typeof tools;
export type Visibility = Record<Tool, boolean>;
export const toolKeys = Object.keys(tools) as Tool[];

export const formats = {
  documents: {
    name: "Documents",
    description: "Organize files, search scans and review text.",
    show: [],
  },
  invoices: {
    name: "Invoices & bookkeeping",
    description: "Track invoices and check totals against the originals.",
    show: ["register", "invoices", "spreadsheets", "charts"],
  },
  analysis: {
    name: "Data analysis",
    description: "Explore tables, run queries and chart results.",
    show: ["register", "spreadsheets", "charts", "sql"],
  },
  coordination: {
    name: "Project coordination",
    description: "Organize records and track work across projects.",
    show: ["register", "spreadsheets"],
  },
  general: {
    name: "General",
    description: "Start with all tools enabled.",
    show: toolKeys,
  },
} satisfies Record<string, { name: string; description: string; show: Tool[] }>;
export type WorkFormat = keyof typeof formats;
export const formatKeys = Object.keys(formats) as WorkFormat[];
export type WorkspaceFeatures = { onboarded: true; format: WorkFormat; tools: Visibility };

export function recommended(format: WorkFormat): WorkspaceFeatures {
  const enabled = new Set<Tool>(formats[format].show);
  return {
    format,
    onboarded: true,
    tools: Object.fromEntries(toolKeys.map((key) => [key, enabled.has(key)])) as Visibility,
  };
}
export const fullWorkspace = recommended("general");

export function showsAction(features: Visibility, action: string | undefined, project: boolean) {
  if (action === "chart") return features.charts;
  if (action === "sql") return features.sql;
  if (project && (action === "extract" || action === "enrich" || action === "view"))
    return features.register;
  return true;
}

export function toggleTool(current: Visibility, key: Tool): Visibility {
  const next = { ...current, [key]: !current[key] };
  if (key === "invoices" && next.invoices) next.register = true;
  if (!next.register) next.invoices = false;
  return next;
}
