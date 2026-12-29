import type { ActionRequest } from "./actionScope";
import { type JobSource, type Kind, rpc } from "./bridge";
import type { RegisterOptions } from "./projects/model";

export type ChartType = "column" | "bar" | "line" | "pie";
export type ChartSpec = {
  type: ChartType;
  title: string;
  x: string;
  y: string[];
  aggregation: "none" | "sum" | "count" | "average" | "min" | "max";
  sort: "source" | "valueAsc" | "valueDesc" | "label";
  xTitle: string;
  yTitle: string;
};
export type ChartSource = Partial<JobSource> & {
  engine?: "duckdb" | "sqlite";
  search?: string;
  name?: string;
  fileId?: string;
  header?: boolean;
  usedRange?: string;
  kind?: Kind;
  project?: string;
  view?: string;
  registerOptions?: RegisterOptions;
  viewName?: string;
  projectVersion?: number;
  epoch?: number;
  sources?: JobSource[];
  proposalId?: string;
  sql?: string;
  limit?: number;
  resultHash?: string;
};
export type ChartPreview = {
  source: ChartSource;
  spec: ChartSpec;
  columns: string[];
  numeric: string[];
  svg: string;
  targets?: { height: number; paths: [number, number, string][] };
  data: {
    inputRows: number;
    labels: string[];
    series: { name: string; values: (number | null)[] }[];
  };
};
export type ChartSummary = {
  id: string;
  appLink?: string;
  version: number;
  updated: number;
  status: "draft" | "saved";
  title: string;
  type: ChartType;
  parent?: string;
  sourceName: string;
  project?: string;
};
export type SavedChart = ChartPreview &
  Pick<ChartSummary, "id" | "version" | "updated" | "status" | "parent"> & {
    appLink: string;
    stale: boolean;
  };
export type ChartRequest =
  | { id: string }
  | { library: true }
  | { context: ActionRequest }
  | { source: ChartSource; spec?: Partial<ChartSpec> };
export function chart<T = SavedChart>(action: string, p: Record<string, unknown> = {}) {
  return rpc<T>("chart", { ...p, action });
}
