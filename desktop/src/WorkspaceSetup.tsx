import { ChartColumn, Check, Files, Folders, LayoutGrid, ReceiptText } from "lucide-react";
import { useState } from "react";
import { asError } from "./bridge";
import type { Workbench } from "./workbench";
import {
  formatKeys,
  formats,
  fullWorkspace,
  recommended,
  type Tool,
  toggleTool,
  toolKeys,
  tools,
  type WorkFormat,
  type WorkspaceFeatures,
} from "./workspaceFeatures";
import "./workspaceSetup.css";

const icons = {
  documents: Files,
  invoices: ReceiptText,
  analysis: ChartColumn,
  coordination: Folders,
  general: LayoutGrid,
};

export function WorkspaceSetup({
  wb,
  onboarding = false,
}: {
  wb: Workbench;
  onboarding?: boolean;
}) {
  const [draft, edit] = useState(wb.workspace);
  const [copy, setCopy] = useState(!!wb.settings?.copyOnAdd);
  const savedLimit = wb.settings?.versionHistoryLimit ?? 30;
  const [limit, setLimit] = useState<string>();
  const count = Number(limit ?? savedLimit);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const [notice, explain] = useState("");
  const changeFormat = (format: WorkFormat) => {
    edit(recommended(format));
    explain("");
  };
  function toggle(key: Tool) {
    const next = toggleTool(draft.tools, key);
    explain(
      key === "invoices" && next.register !== draft.tools.register
        ? "Register tools turned on for the invoice starter."
        : key === "register" && next.invoices !== draft.tools.invoices
          ? "The invoice starter is hidden because it needs register tools."
          : "",
    );
    edit({ ...draft, tools: next });
  }
  async function save(value: WorkspaceFeatures, next = false) {
    wait(true);
    fail("");
    try {
      if (!onboarding && count !== savedLimit) await wb.saveVersionHistoryLimit(count, savedLimit);
      if (!onboarding && copy !== !!wb.settings?.copyOnAdd) await wb.saveCopyOnAdd(copy);
      await wb.saveFeatures(value, next);
      if (!onboarding && wb.preferences === "features") wb.configure();
    } catch (e) {
      fail(asError(e));
    } finally {
      wait(false);
    }
  }
  const switches = (
    <div className="workspace-options">
      <div className="rb-row">
        {onboarding && <h2>Your workspace</h2>}
        <span className="spacer" />
        <button
          type="button"
          className="link"
          disabled={busy}
          onClick={() => changeFormat(draft.format)}
        >
          Restore recommended
        </button>
      </div>
      {toolKeys.map((key) => (
        <label key={key} className="workspace-switch">
          <span>
            <strong>{tools[key][0]}</strong>
            <small>{tools[key][1]}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-checked={draft.tools[key]}
            aria-label={tools[key][0]}
            checked={draft.tools[key]}
            disabled={busy}
            onChange={() => toggle(key)}
          />
        </label>
      ))}
      <p className="feature-note" role="status">
        {notice || "Document management, search and OCR are always available."}
      </p>
    </div>
  );
  return (
    <form
      className={onboarding ? "workspace-setup" : "feature-settings"}
      onSubmit={(e) => {
        e.preventDefault();
        void save(draft, onboarding);
      }}
    >
      {onboarding ? (
        <>
          <div className="setup-step">Step 1 of 2 · Workspace</div>
          <h1>Welcome to Rowbin</h1>
          <p>Choose a starting point. You can change your tools anytime in Settings.</p>
          <div className="setup-columns">
            <fieldset disabled={busy}>
              <legend>What kind of work do you do most?</legend>
              {formatKeys.map((format) => {
                const Icon = icons[format];
                return (
                  <label key={format} className="work-format">
                    <input
                      type="radio"
                      name="format"
                      value={format}
                      aria-label={formats[format].name}
                      checked={draft.format === format}
                      onChange={() => changeFormat(format)}
                    />
                    <Icon size={20} aria-hidden="true" />
                    <span>
                      <strong>{formats[format].name}</strong>
                      <small>{formats[format].description}</small>
                    </span>
                    {draft.format === format && <Check size={16} aria-hidden="true" />}
                  </label>
                );
              })}
            </fieldset>
            {switches}
          </div>
        </>
      ) : (
        <>
          <h3>Features</h3>
          <p>
            Set local history and choose which tools to show. Hiding a tool preserves your work and
            permissions.
          </p>
          <label className="history-limit">
            <span>
              <strong>Version history</strong>
              <small id="history-limit-hint">
                Keep 2–1,000 versions per file. All files share 2 GB.
              </small>
              {count >= 2 && count < savedLimit && (
                <small className="history-warning" role="status">
                  Each file’s next save will remove older versions beyond this limit. Pins and
                  recovery data stay protected.
                </small>
              )}
            </span>
            <input
              type="number"
              aria-label="Versions per file"
              aria-describedby="history-limit-hint"
              min={2}
              max={1000}
              step={1}
              required
              disabled={busy}
              value={limit ?? savedLimit}
              onChange={(e) => setLimit(e.target.value)}
            />
          </label>
          <label className="rb-row">
            Work format
            <select
              value={draft.format}
              disabled={busy}
              onChange={(e) => changeFormat(e.target.value as WorkFormat)}
            >
              {formatKeys.map((format) => (
                <option key={format} value={format}>
                  {formats[format].name}
                </option>
              ))}
            </select>
          </label>
          {switches}
          <label className="workspace-switch">
            <span>
              <strong>Copy files into projects by default</strong>
              <small>
                Otherwise files outside project folders are linked in place. You can change this
                each time.
              </small>
            </span>
            <input
              type="checkbox"
              role="switch"
              aria-checked={copy}
              checked={copy}
              disabled={busy}
              onChange={(e) => setCopy(e.target.checked)}
            />
          </label>
        </>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="setup-actions rb-row">
        {onboarding ? (
          <button
            type="button"
            className="link"
            disabled={busy}
            onClick={() => save(fullWorkspace)}
          >
            Skip setup
          </button>
        ) : (
          <button type="button" className="rb-btn" disabled={busy} onClick={() => wb.configure()}>
            Cancel
          </button>
        )}
        <button type="submit" className="rb-btn primary" disabled={busy}>
          {busy ? "Saving…" : onboarding ? "Continue" : "Save changes"}
        </button>
      </div>
    </form>
  );
}
