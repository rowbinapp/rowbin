import type { Workbench } from "./workbench";

const labels: Record<string, string> = {
  read: "Read, search, SQL and OCR",
  history: "View history",
  propose: "Propose edits",
  edit: "Edit and keep versions",
  create: "Create files and folders",
  export: "Export and copy",
  replace: "Replace originals",
  move: "Move and rename files",
  trash: "Move files to Trash",
  restore: "Restore and pin versions",
  inference: "Use AI and enrichment",
  projectRead: "Read project data",
  projectWrite: "Change records and layouts",
  commands: "Run selected commands",
  servers: "Use selected MCP servers",
};
type Policy = Record<string, string>;

export type Scope = {
  otherFiles?: boolean;
  root: string;
  policy: Policy;
  projects: string[];
  commands: string[];
  servers: string[];
};
export function Permissions({
  wb,
  draft,
  edit,
  disabled = false,
}: {
  wb: Workbench;
  draft: Scope;
  edit: (s: Scope) => void;
  disabled?: boolean;
}) {
  const toggle = (key: "projects" | "commands" | "servers", id: string) =>
    edit({
      ...draft,
      [key]: draft[key].includes(id) ? draft[key].filter((n) => n !== id) : [...draft[key], id],
    });
  return (
    <fieldset disabled={disabled}>
      {!!wb.projects.list.length && !!draft.root && (
        <div className="allow-list">
          <strong>Include projects</strong>
          <p>All source folders of a selected project must be inside the shared folder.</p>
          {wb.projects.list.map((pr) => (
            <label key={pr.id}>
              <input
                type="checkbox"
                checked={draft.projects.includes(pr.id)}
                onChange={() => toggle("projects", pr.id)}
              />
              {pr.name}
            </label>
          ))}
        </div>
      )}
      <div className="allow-list">
        <label>
          <input
            type="checkbox"
            checked={!!draft.otherFiles}
            onChange={(e) => edit({ ...draft, otherFiles: e.target.checked })}
          />
          Organize other file types
        </label>
        <p>
          Include images, archives and other regular files. Agents can see their names and sizes.
          Moving, copying and Trash follow the permissions below. Rowbin won’t read their contents
          into the editor or index.
        </p>
      </div>
      <strong>Permissions</strong>
      {Object.entries(labels).map(([key, label]) => {
        const group = key === "servers" || key === "commands" ? key : null;
        if (key.startsWith("project") && !draft.projects.length) return null;
        return (
          <div key={key} className="policy">
            <label>
              {label}
              <select
                value={draft.policy[key]}
                onChange={(e) =>
                  edit({ ...draft, policy: { ...draft.policy, [key]: e.target.value } })
                }
              >
                {["deny", "ask", "allow"].map((v) => (
                  <option key={v} value={v}>
                    {v[0].toUpperCase() + v.slice(1)}
                  </option>
                ))}
              </select>
            </label>
            {group && draft.policy[key] !== "deny" && (
              <div className="allow-list">
                <p>
                  Only checked integrations are available. They may access data outside this folder
                  and receive client arguments.
                </p>
                {wb.settings?.[group]
                  ?.filter((t) => t.enabled)
                  .map((t) => (
                    <label key={t.name}>
                      <input
                        type="checkbox"
                        checked={draft[group].includes(t.name)}
                        onChange={() => toggle(group, t.name)}
                      />
                      {t.name}
                    </label>
                  ))}
              </div>
            )}
          </div>
        );
      })}
    </fieldset>
  );
}
export function Summary({ draft, wb }: { draft: Scope; wb: Workbench }) {
  const entries = Object.entries(labels).filter(
    ([k]) => !k.startsWith("project") || draft.projects.length,
  );
  return (
    <div className="permission-summary">
      <p>
        <strong>File types</strong>
        {draft.otherFiles
          ? "Documents and data · Other file types for organization"
          : "Supported documents and data only"}
      </p>
      {(["allow", "ask", "deny"] as const).map((level) => {
        const actions = entries
          .filter(([k]) => draft.policy[k] === level)
          .map(([, label]) => label);
        return actions.length ? (
          <p key={level}>
            <strong>{{ allow: "Allowed", ask: "Ask first", deny: "Blocked" }[level]}</strong>
            {actions.join(" · ")}
          </p>
        ) : null;
      })}
      {!!draft.projects.length && (
        <p>
          <strong>Projects</strong>
          {draft.projects
            .map((id) => wb.projects.list.find((p) => p.id === id)?.name ?? id)
            .join(", ")}
        </p>
      )}
      {(["commands", "servers"] as const).map(
        (k) =>
          draft.policy[k] !== "deny" && (
            <p key={k}>
              <strong>{labels[k]}</strong>
              {draft[k].join(", ") || "None selected"}
            </p>
          ),
      )}
    </div>
  );
}
