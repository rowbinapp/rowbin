import { clientName, rpc } from "../bridge";

export const maxFiles = 100;
export type Operation = {
  type: "move" | "mkdir";
  path: string;
  revision?: string | null;
  to?: string | null;
  selected?: boolean;
};
export type Change = Operation & {
  conflict?: string;
  warnings: string[];
  completed: boolean;
  selected: boolean;
  undone: boolean;
};
export type Summary = {
  id: string;
  title: string;
  source: string;
  version: number;
  status: "pending" | "applying" | "interrupted" | "completed" | "rejected" | "revoked" | "undone";
  created: number;
  undoOf?: string;
  remainingOf?: string;
  counts: {
    total: number;
    selected: number;
    completed: number;
    conflicts: number;
    skipped: number;
    undone: number;
    reversible: number;
  };
};
export type ChangeSet = Summary & {
  needsReview: boolean;
  root?: string;
  operations: Change[];
  error?: string;
  appLink: string;
};
export const changes = (action: string, data: Record<string, unknown> = {}) =>
  rpc<ChangeSet>("changes", { action, ...data });
export const progress = (id: string) => rpc<Summary>("changes", { action: "progress", id });
export const plural = (n: number, s: string) => `${n} ${s}${n === 1 ? "" : "s"}`;
export function origin(source: string) {
  if (source === "desktop") return "Desktop";
  if (source === "cli") return "CLI";
  if (source === "local") return "Rowbin";
  return clientName(source);
}
