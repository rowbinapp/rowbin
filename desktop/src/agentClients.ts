import type { Share } from "./Connections";
import { windows } from "./platform";

export const names = {
  codex: "Codex",
  claude: "Claude Code",
  "claude-desktop": "Claude Desktop",
  grok: "Grok",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  pi: "Pi",
  vscode: "VS Code",
  cursor: "Cursor",
  gemini: "Gemini CLI",
  kimi: "Kimi Code",
  hermes: "Hermes",
  zed: "Zed",
  windsurf: "Windsurf",
  custom: "Other MCP client",
};
export type Client = keyof typeof names;
export const clientName = (id: string) =>
  Object.hasOwn(names, id) ? names[id as Client] : names.custom;
export type Agent = { id: Client; cli: boolean; desktop: boolean; automatic: boolean };

export function connectionStatus(s: Share, verified: Map<string, string>) {
  if (s.manual || s.client === "custom") return "Manual setup";
  return verified.get(s.id) === s.version ? "Verified" : "Configured";
}

export const restart: Record<Client, string> = {
  codex: "Start a new Codex session. Restart the desktop app if needed.",
  claude: "Start a new Claude Code session and check /mcp.",
  "claude-desktop": "Quit Claude Desktop completely, reopen it and start a new chat.",
  grok: "Start a new Grok CLI session.",
  antigravity: "Refresh MCP Servers in Antigravity or start a new agy session.",
  opencode: "Restart OpenCode and check /mcp.",
  pi: "Run /reload in Pi and check /mcp.",
  cursor: "Refresh MCP tools in Cursor settings.",
  vscode: "Restart the server from MCP: List Servers in the Command Palette.",
  gemini: "Start a new Gemini CLI session and check /mcp.",
  kimi: "Start a new Kimi Code session.",
  hermes: "Restart Hermes to load the server.",
  zed: "Reopen the agent panel in Zed.",
  windsurf: "Refresh MCP servers in Windsurf.",
  custom: "Restart the client to refresh its tools.",
};
const add: Partial<Record<Client, string>> = {
  codex: "codex mcp add",
  claude: "claude mcp add --scope user --transport stdio",
  grok: "grok mcp add",
  antigravity: "agy mcp add",
  pi: "pi mcp add",
  opencode: "opencode mcp add --global",
  kimi: "kimi mcp add --transport stdio",
};
const help: Partial<Record<Client, string>> = {
  "claude-desktop": "In Claude Desktop developer settings, open the configuration file.",
  cursor: "Open your user MCP configuration in Cursor settings.",
  vscode: "Run MCP: Open User Configuration in the Command Palette.",
  gemini: "Open ~/.gemini/settings.json.",
  hermes: "Open your Hermes config.yaml. The JSON below is also valid YAML.",
  zed: "Open the Zed settings JSON file.",
  windsurf: "Open the raw MCP configuration in Windsurf settings.",
};
function quote(arg: string) {
  if (windows) return `'${arg.replaceAll("'", "''")}'`;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}
export function instructions(s: Share) {
  const cmd = add[s.client];
  const name = s.name;
  const cfg = s.config;
  if (cmd)
    return {
      guide: windows ? "Run this command in PowerShell." : "Run this command in Terminal.",
      snippet: `${cmd} ${quote(name)} -- ${[cfg.command, ...cfg.args].map(quote).join(" ")}`,
    };
  const key =
    s.client === "vscode"
      ? "servers"
      : s.client === "zed"
        ? "context_servers"
        : s.client === "hermes"
          ? "mcp_servers"
          : "mcpServers";
  const entry = s.client === "vscode" ? { type: "stdio", ...cfg } : cfg;
  return {
    guide:
      (help[s.client] ?? "Open your client's MCP configuration.") +
      " Merge this entry with your existing servers.",
    snippet: JSON.stringify({ [key]: { [name]: entry } }, null, 2),
  };
}
