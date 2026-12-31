import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import type { Template } from "./templates";
import type { WorkspaceFeatures } from "./workspaceFeatures";

export type Kind = "pdf" | "csv" | "parquet" | "xlsx" | "docx" | "md" | "txt";
export type Protocol = "chat" | "responses" | "gemini" | "anthropic";
export interface Meta {
  fileId?: string;
  engine?: "duckdb";
  readOnly?: boolean;
  pdf?: { pages: [number, number][]; signed: boolean; languages: string[] };
  path: string;
  kind: Kind;
  name: string;
  revision: string;
  base: string;
  dirty: boolean;
  localVersion: string | null;
  conflict: boolean;
  size: number;
}
export interface OpenFile extends Meta {
  data: string;
}
export type FileItem = {
  supported?: boolean;
  kind?: Kind | "other" | "folder";
  fileId?: string;
  path: string;
  folder?: boolean;
  dirty?: boolean;
  localVersion?: string | null;
};
export type Provider = {
  id: string;
  kind: "cli" | "endpoint";
  protocol?: Protocol;
  preset?: string;
  label: string;
  model: string;
  available: boolean;
  command?: string;
  login?: string;
  disabled?: boolean;
  url?: string;
  keySet?: boolean;
  credentialVersion?: string;
};
export type Integration = {
  name: string;
  enabled: boolean;
  description?: string;
  url?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  timeout?: number;
  tools?: string[];
  keySet?: boolean;
};
export type OcrPack = {
  code: string;
  name: string;
  nativeName: string;
  script: string;
  rtl: boolean;
  cjk: boolean;
  bundled: boolean;
  installed: boolean;
  custom: boolean;
  bytes: number;
};
export type OcrPackList = {
  packs: OcrPack[];
  defaultLanguages: string;
  configuredLanguages: string | null;
  systemLocale: string | null;
  recommendedPack: string | null;
  installedBytes: number;
  userBytes: number;
};
export type Settings = {
  copyOnAdd?: boolean;
  versionHistoryLimit?: number;
  workspaceFeatures: WorkspaceFeatures | { onboarded: false } | null;
  providers: Provider[];
  defaultProvider?: string;
  commands: Integration[] | null;
  servers: Integration[] | null;
  templates: Template[];
  ocrLanguages?: string;
};
export type Selection = {
  line?: number;
  character?: number;
  text?: string;
  range?: string;
  sheet?: string;
  detail?: string;
};
export type Row = Array<string | number | boolean | null>;
export interface Version {
  id: string;
  revision: string;
  size: number;
  created: number;
  origin: string;
  description: string;
  pinned: boolean;
}
export interface VersionList {
  active: string | null;
  versions: Version[];
  usedBytes: number;
  limitBytes: number;
  limit: number;
}
export interface VersionDiff {
  changes: { at: string; before: string | null; after: string | null; clipped: boolean }[];
  total: number;
  offset: number;
  identical: boolean;
}
export interface EnrichedRow {
  row: number;
  values?: Record<string, string>;
  omittedSources?: number | null;
  sources?: string[];
}
export interface Enrichment {
  sourceIndex?: number;
  proposalId: string;
  fields: string[];
  rows: EnrichedRow[];
}
export interface QueryResult {
  engine?: "duckdb" | "sqlite";
  resultHash?: string;
  selectionId?: string;
  selectedRows?: number;
  proposalId?: string;
  columns: string[];
  rows: Row[];
  sources: { alias: string; file: string; revision?: string; columns: string[]; rows: number }[];
  truncated: boolean;
  sql: string;
}
export type EditPreview = { at: string; before: string; after: string };
export interface Proposal {
  id: string;
  job: string | null;
  path: string;
  revision: string;
  status: string;
  preview: EditPreview[];
}
export { clientName } from "./agentClients";
export interface McpCall {
  seq: number;
  job?: string;
  tool: string;
  client: string;
  created: number;
  path?: string;
  result: string;
}
export interface JobSummary {
  client?: string;
  shareTool?: string;
  external?: boolean;
  project?: string;
  projectName?: string;
  id: string;
  thread: string;
  status: string;
  created: number;
  mode: string;
  path: string;
  provider: string;
  prompt?: string;
}
export interface JobEvent {
  type: string;
  cursor: number;
  text?: string;
  id?: string;
  proposal?: Proposal;
  action?: string | Record<string, unknown>;
  sql?: string;
  summary?: string;
  current?: number;
  total?: number;
  unit?: string;
  page?: number;
  matches?: number;
}
export type JobSource = {
  line?: number;
  character?: number;
  languages?: string;
  kind?: Kind;
  path: string;
  revision: string;
  range?: string;
  sheet?: string;
  selection?: string;
};
export interface Job extends Pick<JobSummary, "id" | "thread" | "status" | "created"> {
  request: Omit<JobSummary, "id" | "thread" | "status" | "created"> & {
    origin?: string;
    intent?: string;
    share?: string;
    projectVersion?: number;
    epoch?: number;
    view?: string;
    model?: string;
    name?: string;
    server?: string;
    tool?: string;
    fields?: string[];
    skill?: string;
    skillInstructions?: string;
    template?: string;
    search?: string;
    range?: string;
    sources?: JobSource[];
  };
  events: JobEvent[];
  more: boolean;
  result?: {
    answer?: string;
    calculations?: import("./Calculation").Report[];
    calculationWarnings?: string[];
    plan?: string;
    planPending?: boolean;
    processed?: number;
    skipped?: { name: string; reason: string }[];
    citations?: import("./projects/model").Hit[];
    error?: string;
    stdout?: string;
    stderr?: string;
    pages?: number;
    recognized?: number;
    blank?: number;
    words?: number;
    languages?: string;
    matches?: { page: number; count: number }[];
    sections?: { index: number; text: string; method: string; truncated: boolean }[];
    path?: string;
    size?: number;
    format?: string;
    chart?: { title: string; type: "bar" | "line" | "pie"; labels: string[]; values: number[] };
    spec?: import("./charts").ChartSpec;
    source?: import("./charts").ChartSource;
    evidence?: QueryResult[];
    enrichments?: Enrichment[];
    sourceIndex?: number;
    fields?: string[];
    proposalId?: string;
  } & (QueryResult | { columns?: never; rows?: EnrichedRow[] });
}
type Payload = Record<string, unknown>;
declare global {
  interface Window {
    rowbinTest?: (message: Payload) => Promise<unknown>;
  }
}
const test = import.meta.env.MODE === "desktop_test";
// A broker round trip to revalidate a task may outlive WebKit's user gesture.
// Keep pasteboard access in the desktop shell, outside the workspace/MCP API.
export async function copyText(text: string) {
  if (test) return navigator.clipboard.writeText(text);
  return invoke<void>("copy_text", { text });
}
export async function rpc<T = unknown>(op: string, params: Payload = {}): Promise<T> {
  const request = { ...params, op };
  const value =
    test && window.rowbinTest
      ? await window.rowbinTest(request)
      : await invoke<unknown>("workspace", { request });
  if ((op === "query" || op === "inspect") && (value as { pdfPending?: boolean })?.pdfPending) {
    return watchPdf<T>((value as { id: string }).id);
  }
  return value as T;
}
export async function watchPdf<T>(
  id: string,
  progress?: (event: JobEvent) => void,
  signal?: AbortSignal,
): Promise<T> {
  let after = 0;
  for (;;) {
    if (signal?.aborted) throw new Error("Cancelled");
    const state = await rpc<Job>("job", { id, after });
    for (const event of state.events) {
      after = event.cursor;
      if (event.type === "progress") progress?.(event);
    }
    if (state.more) continue;
    if (state.status === "completed") return state.result as T;
    if (state.status !== "running") throw Error(state.result?.error ?? "PDF task stopped");
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
}
export const formats: Record<Kind, string[]> = {
  parquet: ["parquet"],
  pdf: ["pdf"],
  docx: ["docx"],
  xlsx: ["xlsx"],
  md: ["md", "markdown"],
  txt: ["txt"],
  csv: ["csv", "tsv"],
};
export { fileName as basename } from "./platform";
export function kindOf(path: string): Kind {
  const extension = path.toLowerCase().split(".").pop() ?? "";
  return (Object.keys(formats) as Kind[]).find((k) => formats[k].includes(extension)) ?? "txt";
}

export function readable(path: string) {
  const ext = path.split(".").pop()?.toLowerCase();
  return !!ext && Object.values(formats).some((list) => list.includes(ext));
}
export async function chooseFiles(all = false): Promise<string[]> {
  if (test) return rpc("chooseFiles");
  return (
    (await open({
      multiple: true,
      filters: all
        ? undefined
        : [{ name: "Documents and data", extensions: Object.values(formats).flat() }],
    })) ?? []
  );
}
export async function chooseFolder(): Promise<string | null> {
  if (test) return rpc("chooseFolder");
  return open({ directory: true });
}
export async function chooseTraineddata(): Promise<string | null> {
  if (test) return rpc("chooseTraineddata");
  const picked = await open({
    multiple: false,
    filters: [{ name: "Tesseract language pack", extensions: ["traineddata"] }],
  });
  return Array.isArray(picked) ? (picked[0] ?? null) : picked;
}
export async function destination(
  kind: Kind | "png" | "svg",
  suggested: string,
): Promise<string | null> {
  if (test) return rpc("destination", { kind, suggested });
  const extensions = kind === "png" || kind === "svg" ? [kind] : formats[kind];
  const result = await save({
    defaultPath: suggested,
    filters: [{ name: kind.toUpperCase(), extensions }],
  });
  if (!result) return null;
  return extensions.some((ext) => result.toLowerCase().endsWith(`.${ext}`))
    ? result
    : `${result}.${extensions[0]}`;
}
export async function bindNative(
  load: (paths: string[]) => void,
  beforeExit: () => Promise<boolean>,
  menu: (name: string) => void,
) {
  if (test) return () => {};
  const drain = async () => load(await invoke<string[]>("take_open_files"));
  const stopOpen = await listen("rowbin-open", drain);
  const stopMenu = await listen<string>("rowbin-menu", (e) => menu(e.payload));
  let closing = false;
  const stopDrop = await getCurrentWebview().onDragDropEvent(({ payload }) => {
    document.body.classList.toggle("dropping", payload.type === "over" || payload.type === "enter");
    if (payload.type === "drop") load(payload.paths);
  });
  const stopClose = await getCurrentWindow().onCloseRequested(async (event) => {
    event.preventDefault();
    if (closing) return;
    closing = true;
    try {
      if (await beforeExit()) await getCurrentWindow().destroy();
    } finally {
      closing = false;
    }
  });
  await drain();
  return () => {
    stopOpen();
    stopMenu();
    stopDrop();
    stopClose();
  };
}
export function unpack(encoded: string) {
  const bytes = atob(encoded);
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = bytes.charCodeAt(i);
  return out;
}
export function pack(bytes: Uint8Array) {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 32768)
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 32768)));
  return btoa(parts.join(""));
}
export function column(index: number) {
  let label = "";
  for (let i = index + 1; i; i = Math.floor((i - 1) / 26))
    label = String.fromCharCode(65 + ((i - 1) % 26)) + label;
  return label;
}
export function asError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
export function textCodec(bytes: Uint8Array) {
  const raw = new TextDecoder("utf8", { fatal: true }).decode(bytes);
  const eol: "\r" | "\r\n" | "\n" = raw.includes("\r\n")
    ? "\r\n"
    : raw.includes("\r")
      ? "\r"
      : "\n";
  const bom = bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191;
  return {
    raw,
    eol,
    encode: (content: string) => new TextEncoder().encode((bom ? "\uFEFF" : "") + content),
  };
}
