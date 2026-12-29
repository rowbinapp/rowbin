import { useEffect, useState } from "react";
import { type Provider, rpc } from "./bridge";
import type { ModelInfo } from "./ProviderCatalog";

// Only cache the discovered IDs of saved connections. Profile edits,
// including credential changes, must never reuse a previous response.
const discovered = new Map<string, string[]>();
export function providerName(p: Provider, profiles?: Provider[]) {
  const label = p.label || p.id;
  return profiles?.some((other) => other.id !== p.id && (other.label || other.id) === label)
    ? `${label} (${p.id})`
    : label;
}
export function connectionKey(p: Provider) {
  return JSON.stringify([
    p.id,
    p.command,
    p.url,
    p.protocol,
    p.preset,
    p.credentialVersion,
    p.available,
    p.disabled,
  ]);
}
export function invalidateModels() {
  discovered.clear();
}
export function cachedModels(provider: Provider) {
  return discovered.get(connectionKey(provider));
}
export function cacheModels(provider: Provider, models: string[]) {
  discovered.set(connectionKey(provider), models);
}
export function useCatalogModels(providers: Provider[]) {
  const ids = JSON.stringify([...new Set(providers.map((p) => p.preset).filter(Boolean))]);
  const [data, set] = useState(new Map<string, ModelInfo[]>());
  useEffect(() => {
    let active = true;
    const presets: string[] = JSON.parse(ids);
    void Promise.all(
      presets.map(async (id) => {
        const result = await rpc<{ providers: { models: ModelInfo[] }[] }>("providerCatalog", {
          provider: id,
        }).catch(() => undefined);
        return [id, result?.providers[0]?.models ?? []] as const;
      }),
    ).then((entries) => {
      if (active) set(new Map(entries));
    });
    return () => {
      active = false;
    };
  }, [ids]);
  return data;
}
export type Option = {
  provider: Provider;
  id: string;
  label: string;
  info?: ModelInfo;
  selected: boolean;
};
export function options(
  p: Provider,
  catalog: ModelInfo[] | undefined,
  live: string[] | undefined,
  selected: string | undefined,
  search: string,
  editing: boolean,
): Option[] {
  const current = p.model || "";
  const ids = new Set<string>();
  if (selected) ids.add(selected);
  if (current) ids.add(current);
  if (p.kind === "cli" && (editing || !current)) ids.add("");
  for (const id of live ?? catalog?.map((m) => m.id) ?? []) if (id) ids.add(id);
  const info = new Map(catalog?.map((m) => [m.id, m]));
  const output: Option[] = [];
  for (const id of ids) {
    const m = info.get(id);
    const label = id || "Default model";
    if (![p.label, p.id, label, m?.name].some((v) => v?.toLowerCase().includes(search))) continue;
    output.push({ provider: p, id, label, info: m, selected: id === selected });
  }
  return output.sort((a, b) => Number(b.selected) - Number(a.selected));
}
