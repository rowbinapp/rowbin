import {
  Check,
  ChevronDown,
  CircleAlert,
  Cpu,
  Hash,
  RefreshCw,
  Search,
  Settings2,
  Terminal,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { asError, type Provider, rpc, type Settings } from "./bridge";
import { ComposerMenu } from "./ComposerMenu";
import {
  cachedModels,
  cacheModels,
  connectionKey,
  type Option,
  options,
  providerName,
  useCatalogModels,
} from "./modelChoices";
import { ModelSummary } from "./ProviderCatalog";
import "./composer.css";

type PickerProps = {
  settings?: Settings;
  provider?: Provider;
  providerId?: string;
  model: string;
  change: (id: string, model: string) => void;
  disabled?: boolean;
  configure?: () => void;
  draft?: { discover: () => Promise<string[]>; ready: boolean };
};
export function ProviderPicker(props: PickerProps) {
  const { provider, model, disabled, draft } = props;
  const [anchor, open] = useState<HTMLButtonElement | null>(null);
  const selected =
    model || provider?.model || (provider?.kind === "cli" ? "Default model" : "Choose model");
  const name = provider ? providerName(provider, props.settings?.providers) : props.providerId;
  const caption = draft ? selected : name ? `${name} · ${selected}` : "Choose model";
  const missing = !draft && !!name && !provider?.available;
  const Icon = missing ? CircleAlert : provider?.kind === "cli" ? Terminal : Cpu;
  function close(restore = true) {
    open(null);
    if (restore) anchor?.focus({ preventScroll: true });
  }
  return (
    <>
      <button
        type="button"
        className={`model-trigger rb-row${draft ? " in-settings" : ""}`}
        disabled={disabled}
        aria-label={
          caption === "Choose model"
            ? caption
            : `Choose model · ${caption}${missing ? " · unavailable" : ""}`
        }
        title={missing ? `${caption} · unavailable` : caption}
        aria-expanded={!!anchor}
        onClick={(e) => open(anchor ? null : e.currentTarget)}
      >
        <Icon size={15} />
        {!draft && name && (
          <>
            <span className="ellipsis provider-name">{name}</span>
            <span className="separator">·</span>
          </>
        )}
        <span className="ellipsis model-title">{missing ? "Unavailable" : selected}</span>
        <ChevronDown size={13} />
      </button>
      {anchor && (
        <ComposerMenu anchor={anchor} label="Model chooser" close={close}>
          <ModelMenu {...props} close={close} />
        </ComposerMenu>
      )}
    </>
  );
}

type Listing = { items?: string[]; loading?: boolean; error?: string };
function ModelMenu({
  settings,
  provider,
  model,
  draft,
  change,
  configure,
  close,
}: PickerProps & { close: (restore?: boolean) => void }) {
  const [term, search] = useState("");
  const [cursor, move] = useState(0);
  const [limit, expand] = useState(24);
  const [custom, manual] = useState<Provider>();
  const [value, write] = useState("");
  const [lists, setLists] = useState<Record<string, Listing>>({});
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const active = useRef(true);
  const reveal = useRef<{ key: string; group: Element | null } | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const pending = reveal.current;
    if (!pending || lists[pending.key]?.loading !== false) return;
    reveal.current = null;
    const group = pending.group;
    if (group?.isConnected)
      group.scrollIntoView({
        block: group.clientHeight > (scroll.current?.clientHeight ?? 0) ? "start" : "nearest",
      });
  }, [lists]);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const edited = draft && provider;
  const providers = edited
    ? [edited]
    : [...(settings?.providers ?? [])]
        .filter((p) => p.available || p.id === provider?.id)
        .sort(
          (a, b) =>
            Number(b.id === provider?.id) - Number(a.id === provider?.id) ||
            Number(a.kind === "cli") - Number(b.kind === "cli"),
        );
  const catalog = useCatalogModels(providers);
  const ready = providers.filter((p) => !!draft || p.available);
  const query = term.trim().toLowerCase();
  const all: Option[] = [];
  const groups = providers.map((p) => {
    const key = connectionKey(p);
    const status = lists[key];
    const live = status?.items ?? (draft ? undefined : cachedModels(p));
    const matches = options(
      p,
      catalog.get(p.preset ?? ""),
      live,
      p.id === provider?.id ? model || p.model || "" : undefined,
      query,
      !!draft,
    );
    const items = !draft && !p.available ? [] : matches.slice(0, limit);
    const index = all.length;
    all.push(...items);
    return { key, p, items, index, status, more: matches.length > items.length, live };
  });
  const index = Math.min(cursor, all.length - 1);
  const current = all[index];
  useEffect(() => {
    document.getElementById(`${listId}-${index}`)?.scrollIntoView({ block: "nearest" });
  }, [listId, index]);
  function choose(p: Provider, id: string) {
    change(p.id, id === p.model && !draft ? "" : id);
    close();
  }
  function filter(s: string) {
    reveal.current = null;
    if (scroll.current) scroll.current.scrollTop = 0;
    search(s);
    move(0);
    expand(24);
  }
  async function load(p: Provider, group: Element | null) {
    const key = connectionKey(p);
    reveal.current = { key, group };
    const set = (patch: Listing) =>
      setLists((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }));
    set({ loading: true, error: undefined });
    input.current?.focus({ preventScroll: true });
    try {
      const items = await (draft
        ? draft.discover()
        : rpc<string[]>("providerModels", { id: p.id }));
      if (!active.current) return;
      if (!items.length) throw Error("No models returned. Enter a model ID manually.");
      if (!draft) cacheModels(p, items);
      set({ items, loading: false });
    } catch (e) {
      if (active.current) set({ error: asError(e), loading: false });
    }
  }
  function edit() {
    const p = current?.provider ?? ready[0];
    if (!p) return;
    manual(p);
    write(term.trim());
    queueMicrotask(() => input.current?.focus());
  }
  if (custom)
    return (
      <div className="manual-model">
        <strong>Enter model ID</strong>
        {!draft && (
          <label className="field">
            Provider
            <select
              className="composer-select"
              aria-label="Provider for model ID"
              value={custom.id}
              onChange={(e) => manual(ready.find((p) => p.id === e.target.value))}
            >
              {ready.map((p) => (
                <option key={p.id} value={p.id}>
                  {providerName(p, settings?.providers)}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          Model ID
          <input
            ref={input}
            aria-label="Model ID"
            spellCheck={false}
            value={value}
            onChange={(e) => write(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (value.trim()) choose(custom, value.trim());
              }
            }}
          />
        </label>
        <div className="rb-row">
          <button
            type="button"
            className="rb-btn"
            onClick={() => {
              manual(undefined);
              queueMicrotask(() => input.current?.focus());
            }}
          >
            Back
          </button>
          <div className="spacer" />
          <button
            type="button"
            className="rb-btn primary"
            disabled={!value.trim()}
            onClick={() => choose(custom, value.trim())}
          >
            Use model
          </button>
        </div>
      </div>
    );
  return (
    <>
      <div className="composer-search">
        <Search size={15} />
        <input
          data-initial=""
          role="combobox"
          ref={input}
          aria-label="Search models or providers"
          placeholder={draft ? "Search models" : "Search models or providers"}
          aria-autocomplete="list"
          aria-controls={
            groups
              .filter((g) => g.items.length)
              .map((g) => `${listId}-group-${g.index}`)
              .join(" ") || undefined
          }
          aria-expanded={!!all.length}
          aria-activedescendant={current ? `${listId}-${index}` : undefined}
          value={term}
          onChange={(e) => filter(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") {
              e.preventDefault();
              if (current) choose(current.provider, current.id);
            }
            if (all.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
              e.preventDefault();
              move((index + all.length + (e.key === "ArrowDown" ? 1 : -1)) % all.length);
            }
          }}
        />
      </div>
      <div className="model-scroll" ref={scroll}>
        {groups.map(({ key, p, items, index: start, more, status, live }) => {
          const name = providerName(p, settings?.providers) || "New connection";
          const unavailable = !draft && !p.available;
          if (query && !items.length && ![name, p.id].some((s) => s.toLowerCase().includes(query)))
            return null;
          const showRefresh = draft ? draft.ready : !unavailable;
          return (
            <div key={key} className="model-group">
              <div className="model-group-heading rb-row">
                {p.kind === "cli" ? <Terminal size={14} /> : <Cpu size={14} />}
                <strong className="ellipsis">{name}</strong>
                {unavailable ? (
                  <span>Unavailable</span>
                ) : p.preset && !live ? (
                  <span>Catalog</span>
                ) : null}
                <div className="spacer" />
                {showRefresh && (
                  <button
                    type="button"
                    className="rb-row model-refresh"
                    aria-label={`Refresh models for ${name}`}
                    disabled={status?.loading}
                    onClick={(e) => void load(p, e.currentTarget.closest(".model-group"))}
                    title={
                      draft && p.url ? "Find models at this URL" : `Refresh models for ${name}`
                    }
                  >
                    <RefreshCw
                      size={13}
                      className={status?.loading ? "model-working" : undefined}
                    />
                    {status?.loading
                      ? "Loading…"
                      : status?.error
                        ? "Retry"
                        : draft || p.id === provider?.id || !items.length
                          ? live
                            ? "Refresh"
                            : "Load models"
                          : null}
                  </button>
                )}
              </div>
              {status?.error && (
                <p role="alert" className="menu-error">
                  {status.error}
                </p>
              )}
              {items.length > 0 && (
                <div id={`${listId}-group-${start}`} role="listbox" aria-label={name}>
                  {items.map((item, i) => {
                    const pos = start + i;
                    const human = item.info?.name;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="option"
                        id={`${listId}-${pos}`}
                        tabIndex={-1}
                        aria-selected={item.selected}
                        data-highlight={pos === index}
                        className="model-option rb-row"
                        title={item.label}
                        onMouseMove={() => {
                          if (index !== pos) move(pos);
                        }}
                        onClick={() => choose(p, item.id)}
                      >
                        <span className="check-space">{item.selected && <Check size={15} />}</span>
                        <span className="ellipsis">
                          <span className="ellipsis">{item.label}</span>
                          {human && human !== item.label && (
                            <small className="ellipsis">{human}</small>
                          )}
                        </span>
                        {item.id && item.id === p.model && !draft && <small>Default</small>}
                      </button>
                    );
                  })}
                </div>
              )}
              {more && !unavailable && (
                <button type="button" className="link menu-more" onClick={() => expand(limit + 40)}>
                  Show more models
                </button>
              )}
            </div>
          );
        })}
      </div>
      {!all.length && (
        <p className="menu-note" role="status">
          {!ready.length
            ? "Connect a provider to choose a model."
            : query
              ? "No matching models"
              : draft?.ready
                ? "Load models or enter an ID."
                : "Enter a model ID or set a base URL first."}
        </p>
      )}
      {current?.info && <ModelSummary model={current.info} />}
      <div className="menu-actions">
        {ready.length > 0 && (
          <button type="button" onClick={edit}>
            <Hash size={14} />
            Enter model ID
          </button>
        )}
        {configure && (
          <button
            type="button"
            onClick={() => {
              close(false);
              configure();
            }}
          >
            <Settings2 size={14} />
            Manage providers
          </button>
        )}
      </div>
    </>
  );
}
