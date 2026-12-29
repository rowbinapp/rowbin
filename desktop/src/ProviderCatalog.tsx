import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Globe,
  HardDrive,
  RefreshCw,
  Search,
  Terminal,
} from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { asError, type Protocol, type Provider, rpc } from "./bridge";
import { IconButton } from "./ui";

// Settings uses one long-lived scroll area for nested provider screens.
export function startProviderScreen(node: HTMLElement | null) {
  const section = node?.closest("section");
  if (section) section.scrollTop = 0;
}
export const protocols: Record<Protocol, string> = {
  chat: "OpenAI-compatible",
  responses: "OpenAI Responses",
  anthropic: "Anthropic Messages",
  gemini: "Google Gemini",
};
const routes = {
  direct: "API preset",
  local: "Local server",
  compatible: "Compatible · unverified",
  opencode: "Via OpenCode",
  catalog: "Catalog only",
};
export type ModelInfo = {
  id: string;
  name: string;
  context?: number;
  output?: number;
  inputPrice?: number;
  outputPrice?: number;
  vision: boolean;
  reasoning: boolean;
  tools: boolean;
  openWeights: boolean;
};
type Entry = {
  id: string;
  label: string;
  url: string | null;
  protocol: Protocol;
  route: keyof typeof routes;
  count: number;
  models: ModelInfo[];
};
type Catalog = { version: string; providers: Entry[] };

function matches(model: ModelInfo, query: string) {
  return model.id.toLowerCase().includes(query) || model.name.toLowerCase().includes(query);
}
function details(m: ModelInfo) {
  return [
    m.context && `${m.context.toLocaleString("en")} context`,
    m.output && `${m.output.toLocaleString("en")} output`,
    m.reasoning && "Reasoning",
    m.tools && "Tools",
    m.vision && "Vision",
    m.openWeights && "Open weights",
  ]
    .filter(Boolean)
    .join(" · ");
}
export function ModelSummary({ model }: { model: ModelInfo }) {
  return (
    <div className="model-meta">
      <span>{details(model)}</span>
      {model.inputPrice != null && model.outputPrice != null && (
        <span>
          ${model.inputPrice} input · ${model.outputPrice} output per 1M tokens
        </span>
      )}
    </div>
  );
}
function ProviderDetail({
  entry,
  connect,
  back,
  setup,
  initialQuery,
}: {
  entry: Entry;
  connect: (p: Provider) => void;
  back: () => void;
  setup: () => void;
  initialQuery: string;
}) {
  const [term, type] = useState(initialQuery);
  const [limit, expand] = useState(40);
  const canAdd = !!entry.url;
  const models = entry.models.filter((m) => matches(m, term.trim().toLowerCase()));
  function add(model = "") {
    if (!entry.url) {
      setup();
      return;
    }
    connect({
      id: "",
      label: entry.label,
      preset: entry.id,
      protocol: entry.protocol,
      kind: "endpoint",
      url: entry.url,
      model,
      available: false,
    });
  }
  return (
    <>
      <div className="rb-row" ref={startProviderScreen}>
        <IconButton label="Back to catalog" icon={ChevronLeft} onClick={back} />
        <h3>{entry.label}</h3>
        <span className="spacer" />
        <span className="muted">{routes[entry.route]}</span>
      </div>
      {entry.url ? (
        <div className="catalog-connection">
          <strong>{protocols[entry.protocol]}</strong>
          <code>{entry.url}</code>
          <p>
            {entry.route === "local"
              ? "Start your local server, then find its installed models."
              : entry.route === "compatible"
                ? "This URL comes from models.dev. Verify the destination and authentication method before entering a key."
                : "Use an API key from your provider. API billing may be separate from subscription plans."}
          </p>
          <button type="button" className="rb-btn primary" onClick={() => add()}>
            Configure connection
            <ArrowRight size={14} />
          </button>
        </div>
      ) : (
        <div className="catalog-connection">
          <p>
            {entry.route === "opencode"
              ? "Run opencode auth login in Terminal and choose the provider. Load models from the saved OpenCode connection to see available accounts."
              : "This provider has no direct preset. Check whether your OpenCode installation exposes a model for it."}
          </p>
          <button type="button" className="rb-btn" onClick={setup}>
            <Terminal size={15} />
            Configure OpenCode
          </button>
        </div>
      )}
      {!!entry.models.length && (
        <>
          <div className="rb-row catalog-search">
            <label className="rb-search">
              <Search size={15} />
              <input
                type="search"
                aria-label="Search this provider’s models"
                value={term}
                placeholder="Find a model"
                onChange={(e) => {
                  type(e.target.value);
                  expand(40);
                }}
              />
            </label>
            <span>
              {models.length} {models.length === 1 ? "model" : "models"}
            </span>
          </div>
          <p>
            Published capabilities and prices from models.dev. Check your account for availability
            and billing.
          </p>
          {models.slice(0, limit).map((m) => (
            <div className="catalog-model rb-row" key={m.id}>
              <div>
                <strong>{m.name}</strong>
                <code>{m.id}</code>
                <ModelSummary model={m} />
              </div>
              {canAdd && (
                <button
                  className="rb-btn"
                  type="button"
                  aria-label={`Use ${m.id}`}
                  onClick={() => add(m.id)}
                >
                  Use model
                </button>
              )}
            </div>
          ))}
          {models.length > limit && (
            <button className="rb-btn" type="button" onClick={() => expand((n) => n + 40)}>
              Show more
            </button>
          )}
        </>
      )}
    </>
  );
}

export function ProviderCatalog({
  back,
  connect,
  setup,
}: {
  back: () => void;
  connect: (p: Provider) => void;
  setup: () => void;
}) {
  const [catalog, update] = useState<Catalog>();
  const [term, type] = useState("");
  const [filter, setFilter] = useState("");
  const [error, fail] = useState("");
  const [busy, working] = useState(false);
  const [entry, select] = useState<Entry>();
  const query = useDeferredValue(term.trim().toLowerCase());
  const items = useMemo(
    () =>
      catalog?.providers.filter(
        (e) =>
          (!filter || e.route === filter) &&
          (e.label.toLowerCase().includes(query) ||
            e.id.toLowerCase().includes(query) ||
            e.models.some((m) => matches(m, query))),
      ),
    [catalog, query, filter],
  );
  useEffect(() => {
    rpc<Catalog>("providerCatalog", { details: true }).then(update, (e) => fail(asError(e)));
  }, []);
  async function refresh() {
    working(true);
    fail("");
    try {
      await rpc("refreshCatalog");
      update(await rpc<Catalog>("providerCatalog", { details: true }));
    } catch (e) {
      fail(`Refresh failed. The previous catalog is still available. ${asError(e)}`);
    } finally {
      working(false);
    }
  }
  if (entry)
    return (
      <ProviderDetail
        entry={entry}
        back={() => select(undefined)}
        connect={connect}
        setup={setup}
        initialQuery={
          entry.models.some((m) => matches(m, query)) && !entry.label.toLowerCase().includes(query)
            ? query
            : ""
        }
      />
    );
  return (
    <>
      <div className="rb-row" ref={startProviderScreen}>
        <IconButton label="Back to providers" icon={ChevronLeft} onClick={back} />
        <h3>Provider catalog</h3>
        <span className="spacer" />
        <button
          className="rb-btn"
          type="button"
          onClick={refresh}
          disabled={busy || !catalog}
          title="Update metadata from models.dev"
        >
          <RefreshCw size={13} />
          {busy ? "Refreshing…" : "Refresh"}
        </button>
      </div>
      <p>
        Browse offline. Direct presets appear first. Unverified endpoints may require extra
        configuration.
      </p>
      <div className="rb-row catalog-search">
        <label className="rb-search">
          <Search size={15} />
          <input
            type="search"
            aria-label="Search providers and models"
            value={term}
            placeholder="Search providers and models"
            onChange={(e) => type(e.target.value)}
          />
        </label>
        <select
          className="rb-input"
          aria-label="Connection type"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        >
          <option value="">All connections</option>
          {Object.entries(routes).map(([key, name]) => (
            <option key={key} value={key}>
              {name}
            </option>
          ))}
        </select>
      </div>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {!catalog && !error && <p>Loading the offline catalog…</p>}
      {catalog && (
        <p>
          {items?.length} {items?.length === 1 ? "provider" : "providers"} · models.dev ·{" "}
          {catalog.version}
        </p>
      )}
      {items?.length === 0 && <p>Try another model name or connection type.</p>}
      <div className="catalog-rows">
        {items?.map((e) => {
          const Icon = e.route === "local" ? HardDrive : e.route === "opencode" ? Terminal : Globe;
          return (
            <button key={e.id} type="button" className="rb-row" onClick={() => select(e)}>
              <Icon size={16} />
              <div>
                <strong className="ellipsis">{e.label}</strong>
                <small>
                  {e.route === "local"
                    ? "Discover installed models"
                    : `${e.count} catalog ${e.count === 1 ? "model" : "models"}`}
                </small>
              </div>
              <span>{routes[e.route]}</span>
              <ChevronRight size={15} />
            </button>
          );
        })}
      </div>
    </>
  );
}
