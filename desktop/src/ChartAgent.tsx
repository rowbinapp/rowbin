import { Plug, Sparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { asError, type Job, rpc } from "./bridge";
import type { List, Share } from "./Connections";
import { CopyTask } from "./CopyTask";
import type { ChartPreview, ChartSpec } from "./charts";
import { ProviderPicker } from "./ProviderPicker";
import { pathInside } from "./platform";
import { TemplatePicker } from "./TemplatePicker";
import { Modal } from "./ui";
import type { Workbench } from "./workbench";
import "./actions.css";

export function ChartAgent({
  wb,
  plot,
  close,
  apply,
}: {
  wb: Workbench;
  plot: ChartPreview;
  close: () => void;
  apply: (spec: ChartSpec) => void;
}) {
  const [goal, write] = useState("");
  const [connections, set] = useState<Share[]>();
  const [method, choose] = useState<"client" | "provider">();
  const [providerId, pick] = useState<string>();
  const input = useRef<HTMLTextAreaElement>(null);
  const [model, setModel] = useState("");
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const current = useRef(true);
  const job = useRef("");
  const { source, spec } = plot;
  const provider = wb.settings?.providers.find(
    (p) => p.id === (providerId ?? wb.settings?.defaultProvider),
  );
  const external = !source.sql && !source.proposalId && !source.registerOptions;
  const configuring = !!wb.preferences;
  useEffect(() => {
    if (configuring) return;
    let active = true;
    void rpc<List>("shareList").then(
      (list) => {
        if (active) set(list.items);
      },
      (e) => {
        if (active) fail(asError(e));
      },
    );
    return () => {
      active = false;
    };
  }, [configuring]);
  useEffect(() => {
    current.current = true;
    return () => {
      current.current = false;
    };
  }, []);
  const grants =
    connections?.filter(
      (g) =>
        g.policy.propose !== "deny" &&
        (source.project
          ? g.policy.projectRead !== "deny" && g.projects.includes(source.project)
          : g.policy.read !== "deny" && !!source.path && pathInside(source.path, g.root)),
    ) ?? [];
  const selectedMethod = method ?? (grants.length || !provider?.available ? "client" : "provider");
  const remote = external && selectedMethod === "client";
  const scope = useCallback(
    async () =>
      source.project
        ? {
            project: source.project,
            view: source.view,
            epoch: source.epoch,
            projectVersion: source.projectVersion,
          }
        : {
            sources: [
              {
                path: source.path,
                revision: source.revision,
                sheet: source.sheet,
                range: source.range,
              },
            ],
          },
    [source],
  );
  function cancel() {
    current.current = false;
    if (job.current) void rpc("cancel", { id: job.current }).catch(() => {});
    close();
  }
  async function suggest() {
    if (!provider?.available || busy || !goal.trim()) return;
    wait(true);
    fail("");
    try {
      const { id } = await rpc<{ id: string }>("start", {
        mode: "chartSuggest",
        source,
        spec,
        prompt: goal.trim(),
        provider: provider.id,
        model: model || undefined,
      });
      if (!current.current) {
        void rpc("cancel", { id }).catch(() => {});
        return;
      }
      job.current = id;
      while (current.current) {
        const state = await rpc<Job>("job", { id });
        if (!current.current) return;
        if (state.status === "completed" && state.result?.spec) {
          apply(state.result.spec);
          close();
          return;
        }
        if (state.status !== "running")
          throw Error(state.result?.error || "No suggestion returned.");
        await new Promise((resolve) => setTimeout(resolve, 240));
      }
    } catch (e) {
      fail(asError(e));
    } finally {
      job.current = "";
      wait(false);
    }
  }
  return (
    <Modal title="Ask about this chart" close={cancel}>
      <div className="task-form">
        <div className="task-instructions">
          <div className="rb-row composer-label">
            <label htmlFor="chart-prompt">What would you like to see?</label>
            <TemplatePicker
              wb={wb}
              context={source.project ? "project" : "table"}
              action="chart"
              instructions={goal}
              disabled={busy}
              apply={(t) => {
                write(t.instructions);
                fail("");
                input.current?.focus();
              }}
            />
          </div>
          <textarea
            id="chart-prompt"
            ref={input}
            rows={3}
            aria-label="Chart instructions"
            value={goal}
            disabled={busy}
            onChange={(e) => write(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !remote) {
                e.preventDefault();
                if (!busy && goal.trim() && provider?.available) void suggest();
              }
            }}
            placeholder="Compare total revenue by team, highest first"
          />
        </div>
        {external && (
          <div className="segmented task-method">
            <button
              type="button"
              disabled={busy}
              aria-pressed={remote}
              onClick={() => choose("client")}
            >
              <Plug size={14} /> MCP client
            </button>
            <button
              type="button"
              disabled={busy}
              aria-pressed={!remote}
              onClick={() => choose("provider")}
            >
              <Sparkles size={14} /> Suggest settings
            </button>
          </div>
        )}
        {remote ? (
          <CopyTask
            wb={wb}
            action="chart"
            grants={grants}
            scope={scope}
            goal={
              goal.trim() +
              (source.header === false ? "\nThis range has no header row. Use header: false." : "")
            }
            ready={!!goal.trim()}
            settings={() => wb.configure("access")}
            onCopied={close}
          />
        ) : (
          <>
            <div className="provider-footer">
              <ProviderPicker
                settings={wb.settings}
                provider={provider}
                providerId={providerId}
                model={model}
                change={(id, m) => {
                  pick(id);
                  setModel(m);
                  fail("");
                }}
                disabled={busy}
                configure={() => wb.configure("providers")}
              />
              <div className="rb-row">
                <button type="button" className="rb-btn" onClick={cancel}>
                  {busy ? "Stop" : "Cancel"}
                </button>
                <button
                  type="button"
                  className="rb-btn primary"
                  onClick={suggest}
                  disabled={!goal.trim() || busy || !provider?.available}
                >
                  {busy ? "Suggesting…" : "Preview suggestion"}
                </button>
              </div>
            </div>
            <p className="muted provider-disclosure">
              {provider?.available
                ? "Only your instructions, column names and numeric types go to the provider. Rowbin computes values locally. You can change the suggestion before saving."
                : "Choose an available model or connect a provider in the model menu."}
            </p>
          </>
        )}
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}
