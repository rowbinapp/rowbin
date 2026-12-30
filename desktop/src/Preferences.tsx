import {
  BookOpen,
  Check,
  ChevronLeft,
  Cpu,
  FileStack,
  Globe,
  Plug,
  Plus,
  ScanText,
  SlidersHorizontal,
  Terminal,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { asError, type Integration, type Protocol, type Provider, rpc } from "./bridge";
import { Access, Setup } from "./Connections";
import { invalidateModels, providerName } from "./modelChoices";
import { OcrSettings } from "./OcrLanguages";
import { ProviderCatalog, protocols, startProviderScreen } from "./ProviderCatalog";
import { ProviderPicker } from "./ProviderPicker";
import { credentialStore, windows } from "./platform";
import { TemplateLibrary } from "./TemplateLibrary";
import { IconButton, Modal } from "./ui";
import { WorkspaceSetup } from "./WorkspaceSetup";
import type { Page, Workbench } from "./workbench";
import "./preferences.css";

const nav = {
  features: ["Features", SlidersHorizontal],
  setup: ["Quick setup", BookOpen],
  access: ["MCP access", Plug],
  providers: ["Providers", Cpu],
  ocr: ["OCR languages", ScanText],
  servers: ["MCP servers", Plug],
  commands: ["Commands", Terminal],
  templates: ["Templates", FileStack],
} as const;
const labels = { servers: "server", commands: "command" } as const;
const descriptions = {
  servers:
    "Connect local stdio or remote Streamable HTTP servers. Only enable servers you trust. Discovery can launch their processes.",
  commands:
    "Register a local executable. You’ll see the working directory and every argument before it runs.",
};
export default function Preferences({ wb, page }: { wb: Workbench; page: Page }) {
  return (
    <Modal title="Settings" close={() => wb.configure()} wide>
      <div className="preferences">
        <nav>
          {(Object.keys(nav) as Page[]).map((p) => {
            const [label, Icon] = nav[p];
            return (
              <button
                key={p}
                type="button"
                aria-current={p === page ? "page" : undefined}
                onClick={() => wb.configure(p)}
              >
                <Icon size={16} />
                {label}
              </button>
            );
          })}
        </nav>
        <section key={page}>
          {page === "features" ? (
            <WorkspaceSetup wb={wb} />
          ) : page === "setup" ? (
            <Setup wb={wb} />
          ) : page === "access" ? (
            <Access wb={wb} />
          ) : page === "providers" ? (
            <Providers wb={wb} />
          ) : page === "ocr" ? (
            <OcrSettings wb={wb} />
          ) : page === "templates" ? (
            <TemplateLibrary wb={wb} />
          ) : (
            <Integrations wb={wb} page={page} />
          )}
        </section>
      </div>
    </Modal>
  );
}

function Providers({ wb }: { wb: Workbench }) {
  const [editing, select] = useState<Provider | null>(null);
  const [browse, browsing] = useState(false);
  const [filter, type] = useState("");
  const [status, setStatus] = useState<Record<string, { ok: boolean; message: string }>>({});
  const [busy, setBusy] = useState<{ id: string; action: "check" | "test" | "account" } | null>(
    null,
  );
  const [error, fail] = useState("");
  const settings = wb.settings;
  const [pending, waitFor] = useState("");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!pending) return;
    let cancelled = false;
    const started = Date.now();
    let timer: number;
    async function poll() {
      if (cancelled) return;
      const response = await rpc<{ connected: boolean; description: string }>("providerCheck", {
        id: pending,
      }).catch(() => null);
      if (cancelled) return;
      if (response?.connected || Date.now() - started > 300000) {
        if (response?.connected) {
          invalidateModels();
          void wb.setup();
        }
        setStatus((s) => ({
          ...s,
          [pending]: {
            ok: !!response?.connected,
            message: response?.connected
              ? response.description
              : "Sign-in timed out. Check connection to retry.",
          },
        }));
        waitFor("");
        return;
      }
      timer = window.setTimeout(poll, 2500);
    }
    timer = window.setTimeout(poll, 1800);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [pending, wb]);
  async function account(id: string, op: string) {
    setBusy({ id, action: "account" });
    fail("");
    waitFor("");
    try {
      await rpc(op, { id });
      invalidateModels();
      await wb.setup();
      if (!mounted.current) return;
      if (op === "providerLogin") waitFor(id);
      else if (op === "providerReconnect") await check(id);
      else
        setStatus((s) => ({
          ...s,
          [id]: {
            ok: true,
            message: "Disconnected in Rowbin. Your CLI session stays signed in.",
          },
        }));
    } catch (e) {
      if (mounted.current) fail(asError(e));
    } finally {
      if (mounted.current) setBusy(null);
    }
  }
  async function test(p: Provider) {
    setBusy({ id: p.id, action: "test" });
    fail("");
    try {
      const { id } = await rpc<{ id: string }>("start", {
        mode: "ask",
        sources: [],
        prompt: "Reply with the single word OK.",
        provider: p.id,
        model: p.model,
      });
      for (;;) {
        if (!mounted.current) return;
        const job = await rpc<{ status: string; result?: { answer?: string; error?: string } }>(
          "job",
          { id },
        );
        if (!mounted.current) return;
        if (job.status === "completed") {
          const reply = job.result?.answer?.trim();
          setStatus((s) => ({
            ...s,
            [p.id]: {
              ok: true,
              message: reply
                ? `Inference succeeded · ${reply.slice(0, 80)}`
                : "Inference succeeded",
            },
          }));
          break;
        }
        if (job.status === "waiting") {
          throw Error("Inference requires approval in Agent Activity.");
        }
        if (job.status !== "running") throw Error(job.result?.error || job.status);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } catch (e) {
      if (mounted.current) fail(asError(e));
    } finally {
      if (mounted.current) setBusy(null);
    }
  }
  async function check(id: string) {
    try {
      setBusy({ id, action: "check" });
      const response = await rpc<{ connected: boolean; description?: string; models?: string[] }>(
        "providerCheck",
        { id },
      );
      if (!mounted.current) return;
      setStatus((s) => ({
        ...s,
        [id]: {
          ok: response.connected,
          message: response.description ?? `Connected · ${response.models?.length ?? 0} models`,
        },
      }));
    } catch (e) {
      if (mounted.current) setStatus((s) => ({ ...s, [id]: { ok: false, message: asError(e) } }));
    } finally {
      if (mounted.current) setBusy(null);
    }
  }
  if (browse)
    return (
      <ProviderCatalog
        back={() => browsing(false)}
        connect={(profile) => {
          browsing(false);
          select(profile);
        }}
        setup={() => {
          const opencode = settings?.providers.find((item) => item.id === "opencode");
          if (opencode) {
            browsing(false);
            select(opencode);
          }
        }}
      />
    );
  if (editing)
    return (
      <ProviderForm
        wb={wb}
        profile={editing}
        done={() => {
          select(null);
          setStatus({});
        }}
      />
    );
  return (
    <>
      <div className="rb-row" ref={startProviderScreen}>
        <h3>Providers</h3>
        <span className="spacer" />
        <button type="button" className="rb-btn primary" onClick={() => browsing(true)}>
          <Plus size={14} />
          Browse providers
        </button>
      </div>
      <p>
        Sign in with an installed client or browse 20 cloud providers and local models. Test
        inference sends a short prompt without files and may use your plan or API credit.
      </p>
      {(settings?.providers.length ?? 0) > 4 && (
        <div className="catalog-search">
          <input
            type="search"
            className="rb-input"
            aria-label="Filter connections"
            placeholder="Filter connections"
            value={filter}
            onChange={(e) => type(e.target.value)}
          />
        </div>
      )}
      {settings?.providers
        .filter((p) =>
          [p.label, p.id, p.model].join(" ").toLowerCase().includes(filter.toLowerCase()),
        )
        .map((p) => (
          <div className="provider" key={p.id}>
            <div className="rb-row">
              {p.kind === "cli" ? <Terminal size={16} /> : <Globe size={16} />}
              <strong>{providerName(p, settings.providers)}</strong>
              {settings.defaultProvider === p.id && <span className="tag">Default</span>}
              <div className="spacer" />
              <span
                className={`availability ${p.kind === "cli" ? (p.available ? "found" : "") : status[p.id]?.ok ? "found" : ""}`}
              >
                {p.kind === "cli"
                  ? p.disabled
                    ? "Disconnected"
                    : p.available
                      ? "Installed"
                      : "Not found"
                  : p.keySet
                    ? "Key saved"
                    : "No API key"}
              </span>
            </div>
            <code>{p.command || p.url || p.login}</code>
            {p.kind === "cli" && (
              <p>
                {p.id === "claude"
                  ? "Claude subscription through Claude Code"
                  : p.id === "codex"
                    ? "ChatGPT subscription through Codex"
                    : "OpenCode uses the underlying account and model you select. For an API key, browse OpenCode Go or pay as you go."}{" "}
                {p.model && ` · ${p.model}`}
                {!p.command && (
                  <>
                    <br />
                    Install {p.label} from{" "}
                    {
                      {
                        codex: "developers.openai.com/codex",
                        claude: "code.claude.com",
                        opencode: "opencode.ai",
                      }[p.id]
                    }
                    , then configure its path.
                  </>
                )}
              </p>
            )}
            {pending === p.id && (
              <p role="status">
                Finish sign-in in {p.id === "codex" ? "your browser" : "Terminal"}. Waiting for the
                client…{" "}
                <button className="link" type="button" onClick={() => waitFor("")}>
                  Stop checking
                </button>
              </p>
            )}
            {p.kind === "endpoint" && (
              <p>
                {protocols[p.protocol ?? "chat"]} · {p.model || "Choose a model"}
                {!status[p.id] && " · Unchecked"}
              </p>
            )}
            {status[p.id] && (
              <p className={status[p.id].ok ? "success" : "form-error"}>{status[p.id].message}</p>
            )}
            <div className="rb-row account-row">
              {p.kind === "cli" && p.command && (
                <button
                  type="button"
                  className="rb-btn"
                  disabled={!!busy || !!pending}
                  onClick={() => account(p.id, p.disabled ? "providerReconnect" : "providerLogin")}
                >
                  {busy?.id === p.id && busy.action === "account"
                    ? "Working…"
                    : p.disabled
                      ? "Reconnect"
                      : p.id === "codex"
                        ? "Sign in with ChatGPT"
                        : "Sign in"}
                </button>
              )}
              <button type="button" className="rb-btn" onClick={() => select(p)}>
                Configure
              </button>
              <button
                type="button"
                className="rb-btn"
                disabled={!p.available || !!busy}
                onClick={() => check(p.id)}
              >
                {busy?.id === p.id && busy.action === "check" ? "Checking…" : "Check connection"}
              </button>
              <div className="spacer" />
              <button
                type="button"
                className="rb-btn"
                disabled={!p.available || !!busy || !!pending}
                onClick={() => test(p)}
              >
                {busy?.id === p.id && busy.action === "test" ? "Testing…" : "Test inference"}
              </button>
              {p.kind === "cli" && p.available && (
                <button
                  type="button"
                  className="link"
                  disabled={!!busy || !!pending}
                  onClick={() => account(p.id, "providerDisconnect")}
                >
                  Disconnect
                </button>
              )}
              {settings.defaultProvider !== p.id && (
                <button
                  type="button"
                  className="link"
                  disabled={!p.available}
                  onClick={async () => {
                    try {
                      await rpc("providerDefault", { id: p.id });
                      invalidateModels();
                      await wb.setup();
                    } catch (e) {
                      fail(asError(e));
                    }
                  }}
                >
                  Set default
                </button>
              )}
            </div>
          </div>
        ))}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button
        type="button"
        className="rb-btn primary"
        onClick={() => select({ kind: "endpoint", id: "", label: "", model: "", available: false })}
      >
        <Plus size={14} />
        Add endpoint
      </button>
    </>
  );
}
function ProviderForm({
  wb,
  profile,
  done,
}: {
  wb: Workbench;
  profile: Provider;
  done: () => void;
}) {
  const [p, set] = useState(() => {
    if (!profile.preset || profile.id) return profile;
    const base = profile.preset.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 55);
    let id = base;
    let i = 2;
    while (wb.settings?.providers.some((item) => item.id === id)) id = `${base}-${i++}`;
    return { ...profile, id };
  });
  const [key, secret] = useState("");
  const [forget, remove] = useState(false);
  const [byDefault, prefer] = useState(!profile.disabled && !wb.settings?.defaultProvider);
  const [error, fail] = useState("");
  const [busy, working] = useState(false);
  const fields = (key: "label" | "id" | "url" | "command") => ({
    value: p[key] ?? "",
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
      if (key === "url") {
        set({ ...p, url: e.target.value, preset: undefined });
        return;
      }
      set({ ...p, [key]: e.target.value });
    },
  });
  async function run(work: () => Promise<void>) {
    fail("");
    working(true);
    try {
      await work();
    } catch (e) {
      fail(asError(e));
    } finally {
      working(false);
    }
  }
  return (
    <form
      className="rb-form"
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          if (!profile.id && wb.settings?.providers.some((v) => v.id === p.id))
            throw Error("This provider ID already exists.");
          if (p.kind === "endpoint" && !p.model?.trim())
            throw Error("Choose a model or enter a model ID.");
          await rpc("providerSet", {
            id: p.id,
            command: p.command,
            protocol: p.protocol,
            // A saved account remains editable after a catalog entry disappears.
            preset: profile.id ? undefined : p.preset,
            model: p.model,
            url: p.url,
            label: p.label,
            apiKey: forget ? "" : key || undefined,
            default: byDefault,
          });
          invalidateModels();
          await wb.setup();
          done();
        });
      }}
    >
      <div className="rb-row" ref={startProviderScreen}>
        <IconButton label="Back to providers" icon={ChevronLeft} onClick={done} />
        <h3>{profile.label || "Add endpoint"}</h3>
      </div>
      {p.kind === "endpoint" ? (
        <>
          <label>
            Provider ID
            <input
              placeholder="local"
              required
              pattern={"[a-zA-Z0-9_\\-]+"}
              disabled={!!profile.id}
              {...fields("id")}
            />
          </label>
          <label>
            Display name
            <input placeholder="Local model" {...fields("label")} />
          </label>
          <label>
            API protocol
            <select
              value={p.protocol ?? "chat"}
              onChange={(e) => {
                set({ ...p, protocol: e.target.value as Protocol, preset: undefined });
              }}
            >
              {Object.entries(protocols).map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            {protocols[p.protocol ?? "chat"]} base URL
            <input type="url" required placeholder="http://localhost:11434/v1" {...fields("url")} />
          </label>
          {profile.keySet && (profile.url !== p.url || profile.protocol !== p.protocol) && (
            <p>
              Changing the base URL or protocol requires you to re-enter or remove the saved key.
            </p>
          )}
          {profile.preset === "alibaba" && (
            <p>
              Use the base URL for your Alibaba region and workspace. Replace the suggested
              international URL if your key is workspace-specific.
            </p>
          )}
          <label>
            API key · stored in {credentialStore}
            <input
              type="password"
              autoComplete="off"
              disabled={forget}
              placeholder={p.keySet ? "Leave blank to keep saved key" : "Optional"}
              value={key}
              onChange={(e) => secret(e.target.value)}
            />
          </label>
          {p.keySet && (
            <label className="check">
              <input type="checkbox" checked={forget} onChange={(e) => remove(e.target.checked)} />
              Remove saved key
            </label>
          )}
        </>
      ) : (
        <>
          <label>
            Executable path
            <input placeholder="Detect automatically" {...fields("command")} />
          </label>
          <p>
            To sign in, run <code>{p.login}</code> in Terminal.{" "}
            {p.id === "codex"
              ? "Choose ChatGPT."
              : p.id === "claude"
                ? "Use your Claude subscription."
                : "Choose an OpenCode connection."}
          </p>
        </>
      )}
      <div className="field">
        <span>Model</span>
        <ProviderPicker
          provider={p}
          model={p.model}
          disabled={busy}
          change={(_, model) => set({ ...p, model })}
          draft={{
            ready:
              !p.disabled &&
              (p.kind === "endpoint" ? !!p.url : !!profile.id && p.command === profile.command),
            discover: () =>
              rpc<string[]>(
                "providerModels",
                p.kind === "endpoint"
                  ? {
                      id: profile.id,
                      url: p.url?.trim(),
                      protocol: p.protocol,
                      useSavedKey: !!profile.keySet && !forget && !key,
                      apiKey: !forget && key ? key : undefined,
                    }
                  : { id: profile.id },
              ),
          }}
        />
      </div>
      {(!profile.id || wb.settings?.defaultProvider !== profile.id) && (
        <label className="check">
          <input
            type="checkbox"
            disabled={profile.disabled}
            checked={byDefault}
            onChange={(e) => prefer(e.target.checked)}
          />
          Use by default
        </label>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <div className="modal-actions">
        {profile.id && p.kind === "endpoint" && (
          <button
            className="rb-btn danger"
            disabled={busy}
            type="button"
            onClick={() =>
              run(async () => {
                if (
                  (await wb.decide(
                    "Remove this provider?",
                    "This also deletes its saved API key.",
                    ["Cancel", "Remove"],
                  )) === "Remove"
                ) {
                  await rpc("providerRemove", { id: p.id });
                  invalidateModels();
                  await wb.setup();
                  done();
                }
              })
            }
          >
            <Trash2 size={14} />
            Remove
          </button>
        )}
        <div className="spacer" />
        <button className="rb-btn" type="button" onClick={done}>
          Cancel
        </button>
        <button className="rb-btn primary" type="submit" disabled={busy}>
          Save provider
        </button>
      </div>
    </form>
  );
}

function Integrations({ wb, page }: { wb: Workbench; page: keyof typeof labels }) {
  const [index, select] = useState<number | null>(null);
  const [draft, set] = useState<Integration>({ name: "", enabled: true });
  const [args, argv] = useState("");
  const [remote, transport] = useState(false);
  const [allowed, limitTools] = useState("");
  const [token, setToken] = useState("");
  const [clearToken, forgetToken] = useState(false);
  const [error, fail] = useState("");
  const [busy, working] = useState(false);
  const [tools, discovered] = useState<Record<string, { name: string; description?: string }[]>>(
    {},
  );
  const list = wb.settings?.[page] ?? [];
  const title = labels[page];
  function edit(i: number) {
    const next = list[i] ?? { name: "", enabled: true };
    set(next);
    argv(next.args?.join("\n") ?? "");
    transport(!!next.url);
    limitTools(next.tools?.join("\n") ?? "");
    setToken("");
    forgetToken(false);
    select(i);
    fail("");
  }
  async function save(value: Integration[], secretFor?: string) {
    working(true);
    fail("");
    try {
      const secret =
        secretFor && remote ? (clearToken ? "" : token.trim() || undefined) : undefined;
      await rpc("setSettings", { name: page, value, secretFor, secret });
      setToken("");
      forgetToken(false);
      await wb.setup();
      select(null);
      discovered({});
    } catch (e) {
      fail(asError(e));
    } finally {
      working(false);
    }
  }
  if (index !== null)
    return (
      <form
        className="rb-form"
        onSubmit={(e) => {
          e.preventDefault();
          const next = list.slice();
          const item = {
            name: draft.name.trim(),
            enabled: draft.enabled,
            description: draft.description,
          };
          const tools = allowed
            .split("\n")
            .map((x) => x.trim())
            .filter(Boolean);
          const limits = page === "servers" && tools.length ? { tools } : {};
          next[index] = remote
            ? { ...item, ...limits, url: draft.url }
            : {
                ...item,
                ...limits,
                command: draft.command,
                args: args ? args.split("\n") : [],
                ...(page === "commands" ? { cwd: draft.cwd, timeout: draft.timeout } : {}),
              };
          void save(next, page === "servers" ? item.name : undefined);
        }}
      >
        <div className="rb-row">
          <IconButton label="Back" icon={ChevronLeft} onClick={() => select(null)} />
          <h3>
            {list[index] ? "Edit" : "Add"} {title}
          </h3>
        </div>
        <label>
          Name
          <input
            required
            disabled={!!draft.keySet}
            value={draft.name}
            onChange={(e) => set({ ...draft, name: e.target.value })}
          />
        </label>
        <label>
          Description
          <input
            value={draft.description ?? ""}
            placeholder="What does this integration do?"
            onChange={(e) => set({ ...draft, description: e.target.value })}
          />
        </label>
        {page === "servers" && (
          <label>
            Transport
            <select
              disabled={!!draft.keySet}
              value={remote ? "http" : "stdio"}
              onChange={(e) => transport(e.target.value === "http")}
            >
              <option value="stdio">Local process · stdio</option>
              <option value="http">Streamable HTTP</option>
            </select>
          </label>
        )}
        {remote ? (
          <label>
            URL
            <input
              type="url"
              required
              placeholder="https://example.com/mcp"
              value={draft.url ?? ""}
              onChange={(e) => set({ ...draft, url: e.target.value })}
            />
          </label>
        ) : (
          <>
            <label>
              Absolute executable path
              <input
                required
                placeholder={windows ? "C:\\Program Files\\…" : "/usr/local/bin/…"}
                value={draft.command ?? ""}
                onChange={(e) => set({ ...draft, command: e.target.value })}
              />
            </label>
            <label>
              Arguments · one per line
              <textarea rows={3} value={args} onChange={(e) => argv(e.target.value)} />
            </label>
            {page === "commands" && (
              <>
                <label>
                  Working directory
                  <input
                    value={draft.cwd ?? ""}
                    placeholder="Rowbin’s commands folder"
                    onChange={(e) => set({ ...draft, cwd: e.target.value })}
                  />
                </label>
                <label>
                  Timeout in seconds
                  <input
                    type="number"
                    min={1}
                    max={180}
                    value={draft.timeout ?? 30}
                    onChange={(e) => set({ ...draft, timeout: Number(e.target.value) })}
                  />
                </label>
              </>
            )}
          </>
        )}
        {page === "servers" && remote && (
          <>
            <label>
              Bearer token · {credentialStore}
              <input
                type="password"
                autoComplete="off"
                value={token}
                disabled={clearToken}
                onChange={(event) => setToken(event.target.value)}
                placeholder={draft.keySet ? "Leave blank to keep saved token" : "Optional"}
              />
            </label>
            {draft.keySet && (
              <label className="check">
                <input
                  type="checkbox"
                  checked={clearToken}
                  onChange={(event) => forgetToken(event.target.checked)}
                />
                Remove saved token
              </label>
            )}
          </>
        )}
        {page === "servers" && (
          <label>
            Allowed tools · one name per line
            <textarea
              rows={2}
              value={allowed}
              placeholder="Blank allows all tools with approval"
              onChange={(e) => limitTools(e.target.value)}
            />
          </label>
        )}
        <p>
          Keep secrets out of URLs, arguments and descriptions. Settings and approval details are
          saved on this computer.
          {page === "servers" && draft.keySet
            ? " Remove the saved token before renaming this connection or changing transport."
            : ""}
        </p>
        <label className="check">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => set({ ...draft, enabled: e.target.checked })}
          />
          Enabled
        </label>
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        <div className="modal-actions">
          {list[index] && (
            <button
              type="button"
              className="rb-btn danger"
              disabled={busy}
              onClick={async () => {
                if (
                  (await wb.decide(
                    `Remove ${list[index].name}?`,
                    list[index].keySet
                      ? "This deletes the saved token."
                      : "You can add it again later.",
                    ["Cancel", "Remove"],
                  )) === "Remove"
                )
                  await save(list.filter((_, i) => i !== index));
              }}
            >
              Remove
            </button>
          )}
          <div className="spacer" />
          <button type="button" className="rb-btn" onClick={() => select(null)}>
            Cancel
          </button>
          <button type="submit" className="rb-btn primary" disabled={busy}>
            Save {title}
          </button>
        </div>
      </form>
    );
  return (
    <>
      <h3>{nav[page][0]}</h3>
      <p>{descriptions[page]}</p>
      {page === "servers" && (
        <button type="button" className="link" onClick={() => wb.configure("access")}>
          Use Rowbin in another agent → MCP access
        </button>
      )}
      {list.map((item, i) => (
        <div className="provider" key={item.name}>
          <div className="rb-row">
            <strong>{item.name}</strong>
            <div className="spacer" />
            {item.enabled ? (
              <span className="success rb-row">
                <Check size={13} />
                Enabled
              </span>
            ) : (
              <span className="muted">Disabled</span>
            )}
          </div>
          <code>{item.url || item.command || item.description}</code>
          <div className="rb-row">
            <button type="button" className="rb-btn" onClick={() => edit(i)}>
              Configure
            </button>
            {page === "servers" && item.enabled && (
              <button
                type="button"
                className="rb-btn"
                disabled={busy}
                onClick={async () => {
                  working(true);
                  fail("");
                  try {
                    const items = await rpc<{ name: string; description?: string }[]>("discover", {
                      name: item.name,
                    });
                    discovered((s) => ({ ...s, [item.name]: items }));
                  } catch (e) {
                    fail(asError(e));
                  } finally {
                    working(false);
                  }
                }}
              >
                Discover tools
              </button>
            )}
          </div>
          {tools[item.name]?.map((tool) => (
            <details key={tool.name} className="tool-description">
              <summary>{tool.name}</summary>
              <p>{tool.description}</p>
            </details>
          ))}
          {tools[item.name]?.length === 0 && <p>No tools found</p>}
        </div>
      ))}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button type="button" className="rb-btn primary" onClick={() => edit(list.length)}>
        <Plus size={14} />
        Add {title}
      </button>
    </>
  );
}
