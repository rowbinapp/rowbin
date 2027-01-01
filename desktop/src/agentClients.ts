import labels from "../../crates/rowbin/src/sharing/labels.json";
import type { Share } from "./Connections";

export const names = labels.names;
export type Client = keyof typeof names;
export const clientName = (id: string) =>
  Object.hasOwn(names, id) ? names[id as Client] : names.custom;
export type Agent = {
  id: Client;
  cli: boolean;
  desktop: boolean;
  settings: boolean;
  automatic: boolean;
};

export function connectionStatus(s: Share, verified: Map<string, string>) {
  if (s.manual || s.client === "custom") return "Manual setup";
  return verified.get(s.id) === s.version ? "Verified" : "Configured";
}

export const restart = labels.restart;
