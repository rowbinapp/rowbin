<div align="center">
  <img src="src-tauri/icons/icon.png" width="112" height="112" alt="Sail, the Rowbin icon" />
  <h1>Rowbin</h1>
  <p><strong>A local workspace for documents, data, and AI&nbsp;agents.</strong></p>
  <p>
    <a href="#development"><img src="assets/readme/rust.svg" alt="Rust 1.97 or later" /></a>
    <a href="#mcp-server"><img src="assets/readme/mcp.svg" alt="MCP server" /></a>
    <a href="#license"><img src="assets/readme/license.svg" alt="MIT license" /></a>
  </p>
  <p>
    <a href="#overview">Overview</a> ·
    <a href="#installation">Installation</a> ·
    <a href="#connect-your-ai-agent">Connect your AI agent</a> ·
    <a href="#quick-start">Quick start</a> ·
    <a href="#features">Features</a> ·
    <a href="#integrations">Integrations</a> ·
    <a href="#development">Development</a> ·
    <a href="#license">License</a>
  </p>
</div>

![Rowbin plotting quarterly revenue and cost from 12 monthly rows in Sales.csv](assets/readme/quarterly-sales.png)

## Overview

Organize files, edit documents and check data on your computer. Use the
desktop app, the [CLI](#command-line) or an [MCP agent](#mcp-server). All
three work with the same files, drafts, saved versions and review queue.

Try asking an agent to file this month's invoices, calculate totals by
currency and propose a report. Review the moves, inspect the source rows
and decide what to keep. You can also organize, search, scan and analyze
files offline without configuring an agent or a provider.

## Installation

[Download Rowbin from GitHub Releases](https://github.com/rowbinapp/rowbin/releases/latest)

| Platform | Install | Portable |
| --- | --- | --- |
| **macOS 14+ · Apple Silicon** | Open the **DMG** and drag `Rowbin.app` to Applications. Use the **PKG** to also install the CLI at `/usr/local/bin/rowbin`. | Extract the **ZIP** and keep `rowbin` beside `Rowbin.app`. Examples are included. |
| **Windows x64** | Run the **setup EXE** for your account or the **MSI** for all users. WebView2 is required. | Extract the **ZIP** and open `rowbin-desktop.exe`. Keep `rowbin.exe` and `pdf-runtime` beside it. |
| **Linux x64** | On Debian-based systems with WebKitGTK 4.1, install the **DEB**. Run `rowbin` for the CLI. | Make the **AppImage** executable and launch it. Pass `--cli` to use the CLI. |

<details>
<summary>Verify your download and check signing information</summary>

Compare the result with the matching entry in `SHA256SUMS` from the same release.

| Platform | SHA-256 command |
| --- | --- |
| macOS | `shasum -a 256 filename` |
| Windows (PowerShell) | `Get-FileHash filename -Algorithm SHA256` |
| Linux | `sha256sum filename` |

The Mac app is ad hoc signed. The DMG and PKG are unsigned. None are notarized.
If macOS blocks the download, [build from source](#build-from-source).
Windows builds are unsigned.

</details>

## Connect your AI agent

After installing Rowbin, run one command for the agent you use. For Claude Code,
run this in Terminal.

```sh
rowbin mcp install claude
```

Enter the path to a dedicated folder, review access and confirm. Rowbin
registers a local MCP server for your user account and checks its tools.
Start a new agent session and ask it to list the files in the shared folder.
You can keep the Rowbin window closed. No separate AI provider is required.

| Client | Quick setup |
| --- | --- |
| Claude Code | `rowbin mcp install claude` |
| Codex Desktop and CLI | `rowbin mcp install codex` |
| Cursor | `rowbin mcp install cursor` |
| Claude Desktop on macOS | `rowbin mcp install claude-desktop` |
| Grok CLI | `rowbin mcp install grok` |
| Antigravity | `rowbin mcp install antigravity` |
| OpenCode | `rowbin mcp install opencode` |
| Pi | `rowbin mcp install pi` |

Run `rowbin mcp clients` for detection results and manual setup options.
If `rowbin` isn't on PATH, use `/Applications/Rowbin.app/Contents/MacOS/rowbin`
on macOS, the installed `rowbin.exe` on Windows, or the Linux AppImage with
`--cli`. For a portable Mac build, use `./rowbin`. Earlier releases support
[setup in Desktop](#mcp-server).

**Check the folder before sharing.** Access includes subfolders and applies
across the client's projects. Other apps can import the registration. An
agent or its AI provider may receive supported files, drafts and history.
By default edits and exports need approval, and external commands and other
MCP servers are blocked. Manage permissions in **Settings → MCP access**.

## Quick start

The CLI includes the MCP server and PDF/OCR runtime. On Windows and Linux,
use Ctrl in place of ⌘ in the examples. For the portable Mac ZIP, run the
examples from the extracted folder without the `release/` prefix.

### Build from source

For [Linux and Windows](#packaging-linux-and-windows), follow the platform build instructions.
On macOS, you'll need an **Apple Silicon Mac running macOS 14 or later**,
Xcode Command Line Tools with Swift, CMake, Rust 1.97+ with Clippy and rustfmt, and Bun.
The first build downloads dependencies and verifies the checksums of the PDF
and OCR components.

```sh
git clone https://github.com/rowbinapp/rowbin.git
cd rowbin
bun install --frozen-lockfile
bun run build
open release/Rowbin.app
```

The build puts the app, CLI, sample files, DMG and PKG in `release/`.

### Set up your workspace

1. Open a file or folder from **Files**. Use **…** beside a file or in
   the active document's toolbar to rename, move, duplicate or send it to
   Trash. **New folder** creates a folder inside the one you're browsing.
2. Choose **New project** to search and organize a collection. In the
   project's **Files** tab, **Add files** links outside files in place by
   default. **Copy into project** makes an independent copy. Change the
   default in **Settings → Features**.
3. After creating a file or project, or adding files, choose **Connect an
   agent** to review access, **Prepare task** to reuse a matching connection,
   or **Not now**. Preparing a task copies instructions and checked references
   to your clipboard when you click **Copy task**. You decide where to paste it.

An outside link stays out of project search and project sharing. Removing
the link leaves the original alone. Existing permissions for its own folder
still apply. Files copied into a shared folder inherit that folder's access.

The optional **Setup guide** helps you choose a work format. Change the
visible tools in **Customize workspace** or **Settings → Features**. Hiding
a tool preserves existing work, reviews and agent permissions.

### Recreate the chart

If **Create chart** is hidden, turn on **Charts** in **Settings → Features**.

1. Open `release/Examples/Sales.csv`. The [sample data](desktop/examples/Sales.csv)
   contains one row per month.
2. Press **⌘J** and choose **Create chart**. Select **Column**, set **Category**
   to **Quarter** and set **Aggregation** to **Sum**.
3. Select **Revenue** and **Cost** under **Values**, then choose **Save chart**.
   Switch to **Data** and click the Q1 revenue total (62,750). **Show calculation**
   lists January (18,400), February (20,750) and March (23,600).
   Select February to open B3.
4. Reopen the chart from **Home → Chart library** to preview a refresh when
   the source changes or export it as PNG or SVG.

The Home shortcut appears after your first save. To browse saved charts or
agent drafts without leaving a table or project, use **Actions → Chart library**.
Drafts also appear in **Review inbox**, even when Charts is hidden.

## Features

### Review a group of file changes

In a folder or a project's **Files** tab, select up to 100 files. Shift-click
to select a range. **Select all files** follows the current filter. Choose
**Move** to pick a destination and optionally create nested folders, or
**Rename** to find and replace literal text, add a prefix or suffix, or
number files in order. The preview keeps extensions intact.

1. Choose **Review changes**. Rowbin saves a *change set* in **Review inbox**.
   The files stay in place until you apply it.
2. Check both paths and any warnings about leaving a project or entering a
   shared folder. Click the conflict count to see the affected rows. Edit a
   destination or uncheck a row, then choose **Save review**.
3. Check the revised selection and choose **Apply**. Rowbin checks the whole
   selection before creating folders and moving files. It checks each step
   again as it runs. A late conflict stops the batch. **Review remaining**
   opens a separate proposal for the unfinished steps.
4. Open the result in **Agent Activity** and choose **Undo** to review
   reverse moves. Only unchanged files with available original paths are
   eligible. Created folders stay in place.

The [CLI](#review-a-change-set-from-the-cli) and connected agents can prepare
the same review. No model or account is required for manual organization.

### Check a count or sum

Select a register total, a value on a project chart or **Show calculation** in
Chart Studio. Compare **Included**, **Needs review** and **Filtered out**.
A known amount awaiting approval appears beside the total. Open its record to
check the proposed value against the source. Currency columns can use one
three-letter code or a code from another field. Rowbin keeps units separate.

In `Orders.parquet`, filter by `North` and click **Sum** in the Revenue statistics.
Of 3,012 matches, 2,409 contribute a value and 603 have no revenue recorded.
The calculation covers every page. Select an entry to open its original row.

Saved charts retain their numbers until you confirm a refresh. Rowbin can
keep compact spreadsheet and register evidence with the snapshot. Dataset
details require the matching revision. SQL charts show the statement and
source revisions when individual rows cannot be identified.

### Find a number in its original document

Choose **Home → New project** and select `release/Examples/Invoices`. Once
indexing finishes, press **⌘K**, search for `printer paper` and select the
match. Choose **Open source** to jump to line 7 of [Cedar.txt](desktop/examples/Invoices/Cedar.txt).
The next line gives the invoice total of **$225**.

![Source preview highlighting “Printer paper and envelopes” on line 7 of Cedar.txt in the Vendor invoices project](assets/readme/invoice-evidence.png)

- **Build a register.** Each document gets a row. Add fields, check extracted
  values against their source, and save filtered or grouped views. In the example
  above, [Teams.csv](desktop/examples/Invoices/Teams.csv) maps invoices to teams.
- **Reconcile invoices.** In **New project**, choose **Invoice register** under
  **Project starter**. If it’s hidden, enable **Invoice starter** in
  **Settings → Features**. The **Invoices & bookkeeping** workspace also has
  a **New invoice register** shortcut on Home. Review matches before calculating
  totals. Project SQL uses reviewed field values and manual corrections.
  Export the register to CSV, TSV or XLSX.
- **Research scanned documents.** Run optical character recognition (OCR)
  locally, search the text and return to the page to check a quote. Try the
  [scanned PDF example](#search-a-scanned-pdf) without an AI provider.
- **[Save a workflow](#repeat-a-register-review).** Review new or changed
  documents together, keep corrections and check projected totals by currency.
  Use action templates to save instructions for individual tasks.

### Supported files

| Files | Desktop | Read-only SQL | Save or export |
| --- | --- | --- | --- |
| DOCX | Edit rich text | Paragraphs | DOCX |
| XLSX | Edit worksheets | Sheet or range | XLSX |
| CSV, TSV | Edit, filter and chart rows | Table or range | CSV or TSV |
| Large CSV, TSV and Parquet | Browse pages, sort, filter, inspect columns and chart | DuckDB over the full dataset | New CSV |
| Markdown | Edit and preview side by side | Lines | Markdown |
| Plain text | Edit text | Lines | Text |
| PDF | Read, search and run OCR | Pages with text and OCR metadata | Original or searchable PDF, text or Markdown |
| Other regular files, including images and archives | List, check size, rename, move, duplicate or send to Trash | — | Byte-for-byte duplicate |

SQL runs on the selected data. Use `_row` to trace a result to its source row,
paragraph, line or page. For documents, `content` holds the text.

### Working with large datasets

Open `release/Examples/Orders.parquet` and filter for `North`. The grid shows a
page at a time. Click the statistics icon beside **Revenue** to see 603 missing
values across all 3,012 matching orders. **Create chart** and **Export CSV**
use the entire filtered view. The original stays read-only.

![Orders.parquet sorted by units, showing revenue statistics for 3,012 orders in the North region](assets/readme/dataset-view.png)

Rowbin bundles [DuckDB](https://github.com/duckdb/duckdb-rs) for Parquet and
CSV/TSV files above 64 MiB, four million cells, 1,048,576 rows or 16,384 columns.
It runs offline in a local worker. SQLite still manages the workspace, search,
drafts and versions, and handles queries on editable files and project registers.
There is no database setup or migration.

On Windows, each DuckDB request copies its inputs into a temporary folder
and removes it when the request finishes. Leave space on the temporary drive
for the inputs, any exported CSV and query scratch files.

## Integrations

An external agent can call Rowbin tools through the **Model Context Protocol
(MCP)**. A **provider** runs AI actions you start inside Rowbin. You can use
either connection independently, or leave both disconnected.

### MCP server

#### Manage a connection from Terminal

Use `--print` to preview permissions without creating a connection. Substitute
your own folder and client in these examples.

```sh
rowbin mcp install codex --folder ./reports --print
rowbin mcp install codex --folder ./reports
rowbin mcp connections
rowbin mcp verify codex --folder ./reports
```

Running install again checks the same connection and repairs a missing entry
without resetting permissions. Rowbin leaves conflicting entries in place.
Use `rowbin mcp uninstall codex` to revoke access. If the client has multiple
connections, select one with `--folder` or `--name` from `rowbin mcp connections`.
Revocation works while the client is offline. Remove any remaining manual
entry in the client. The separate `rowbin mcp list` command lists external
servers that Rowbin can use.

For VS Code, Gemini CLI, Kimi Code, Hermes, Zed, Windsurf and other clients,
use the ID from `rowbin mcp clients`. For example, run
`rowbin mcp install vscode` and follow the instructions. Adding `--manual`
also requests a private command or snippet for an automatic client. Merge
only the generated entry and keep its contents private.

For scripts and local agents, run the preview with `--json`. After the user
approves the exact client, folder and permissions, run
`rowbin mcp install codex --folder ./reports --yes --json`. This skips the
interactive confirmation. Check `registered` and `verified` for automatic
setup. Manual results include `instructions`. The `serverVerified` field
confirms only that Rowbin returned its tool list. Test the connection in a
fresh client session.

#### Connect in Desktop

1. Choose **Connect an agent** when working with a file or project, or open
   **Settings → MCP access → Share folder**. Rowbin can register its server
   directly with Codex (desktop and CLI share one connection), Claude Code,
   Cursor, Claude Desktop on macOS, Grok CLI, Antigravity, OpenCode and Pi. Expand **Other agents**
   if your client isn't listed.
2. Choose a dedicated folder such as `release/Examples`. By default, agents can
   read supported files and drafts in that folder and its subfolders and propose
   changes. Edits and exports require approval. Use **Advanced permissions** to
   change these defaults or include existing projects. **Organize other file
   types** is off by default for new and existing connections. Turning it on
   includes names and metadata for other regular files throughout the folder.
   The move, copy and Trash rules still apply. These files have no content
   reader, editor, OCR, SQL or search indexing in Rowbin.
3. Choose **Review access → Connect and verify**. For **Manual setup**, follow
   the instructions shown for that client. Start a new client session and try
   the prompt below. Open **Agent Activity** with **⇧⌘J** to review requests.

> Inspect Sales.csv and calculate revenue by quarter. Show the SQL you used,
> create a column chart for review and give me the Rowbin link to the draft.

Each agent has its own connection. In **Settings → MCP access**, you can verify
it, change permissions or revoke access. When creating a project, select which
connections can use its register and page. A connection is eligible only if
its shared folder contains every source folder in the project.

| Task | Example tools |
| --- | --- |
| Browse and check a working revision | `rowbin_list`, `rowbin_status` |
| Propose a batch and follow its status | `rowbin_propose_changeset`, `rowbin_get_changeset` |
| Organize files under a revocable grant | `rowbin_create`, `rowbin_mkdir`, `rowbin_move`, `rowbin_duplicate`, `rowbin_trash` |
| Inspect a file or recognize scanned pages | `rowbin_inspect`, `rowbin_ocr` |
| Trace a count or sum | `rowbin_chart_calculation`, `rowbin_dataset_calculation`, `rowbin_project_calculation` |
| Calculate totals or propose new columns | `rowbin_query`, `rowbin_enrich` |
| Propose an edit or a chart | `rowbin_propose`, `rowbin_create_chart` |
| Locate and verify project evidence | `rowbin_project_search`, `rowbin_project_passage` |
| Prepare a saved workflow for review | `rowbin_project_workflows`, `rowbin_project_workflow_preview`, `rowbin_project_workflow_propose` |

Available tools depend on the scope and permissions. For an editable table,
an agent can select `_row` with `rowbin_query` and `selectFor`, then pass the
resulting `selectionId` to `rowbin_enrich`. For a read-only dataset, use a query
to select a smaller subset and export it to a new CSV in the app or CLI.

<details>
<summary>Configure a stdio server for one folder</summary>

From the repository root, the following command starts a server for the example
folder. It waits for an MCP client on standard input.

```sh
./release/rowbin mcp serve --root "$PWD/release/Examples"
```

For clients that read `mcpServers` JSON, replace both absolute paths below with
your own. Keep the portable CLI beside `Rowbin.app` for PDF and OCR support.

```json
{
  "mcpServers": {
    "rowbin": {
      "command": "/absolute/path/to/rowbin/release/rowbin",
      "args": ["mcp", "serve", "--root", "/absolute/path/to/rowbin/release/Examples"]
    }
  }
}
```

This configuration fixes the root in the client. It supports listing and
checking supported files. To grant file management operations or include
other file types, create a revocable connection in **MCP access**.

</details>

### Review an agent's work

For file organization, select files and choose **Prepare task**. Check the
references, then paste the task into your MCP client. For example, ask it to
group invoices by month and return one review link. The client calls
`rowbin_status` for each source and includes the exact revisions in
`rowbin_propose_changeset`. It can read the outcome by ID with
`rowbin_get_changeset`. Both tools require a revocable connection.

The proposal stays pending even when the connection has **Allow** on moves.
Only the desktop or a trusted local CLI can apply, reject or undo a batch.
Single-file tools retain their own permissions. To require approval for
direct moves and folder creation too, set those permissions to **Ask**.
Changing or revoking the connection invalidates its pending proposals.

Select text or cells and choose **⌘J → Ask → MCP client** to prepare a task.
Check the task before pasting it into your client. The selection describes what
to work on. The connection determines what the client can access.

![Spring plan.md open in Rowbin with two edits awaiting review in Agent Activity](assets/readme/agent-review.png)

In the example above, the agent proposed two edits to the
[spring plan](desktop/examples/Spring%20plan.md). Choose **Review changes**
to compare the proposed text with the original.
Reject the proposal, keep a local version, save a copy or replace the original.
A `rowbin://` link opens the relevant item in the same local profile without
granting additional access.

### Providers for in-app actions

Choose **Home → Connection setup → Connect AI** if you want to ask questions, extract fields or enrich a
table inside Rowbin.

| Connection | Examples |
| --- | --- |
| Installed CLI with its own sign-in | Codex, Claude Code, OpenCode |
| Local model server | Ollama, LM Studio, vLLM |
| Hosted API | OpenAI, Anthropic, Google Gemini, OpenRouter |
| Custom endpoint | A compatible API you configure |

The [offline model catalog](crates/rowbin/catalog/README.md) helps you find
models. A listing alone doesn't configure a connection or verify account access.

## Command line

Run these from the repository root after building. The CLI uses the same
workspace as the desktop app.

```sh
./release/rowbin --version
./release/rowbin inspect release/Examples/Sales.csv
./release/rowbin query --file release/Examples/Sales.csv \
  "SELECT Quarter, SUM(Revenue) AS revenue FROM data GROUP BY Quarter ORDER BY Quarter"
```

| Q1 | Q2 | Q3 | Q4 |
| ---: | ---: | ---: | ---: |
| 62,750 | 81,700 | 99,000 | 124,400 |

### Organize a working folder

The following example makes a copy of the bundled CSV in a new folder.
Use a fresh destination each time.

```sh
./release/rowbin list release/Examples
./release/rowbin mkdir Reports
./release/rowbin duplicate release/Examples/Sales.csv --to Reports/Review.csv
./release/rowbin --json status Reports/Review.csv
./release/rowbin move Reports/Review.csv --to Reports/Quarterly.csv
```

`rename` is an alias for `move`. For scripts, pass the `revision` from
`status` with `--revision` to `move`, `duplicate` or `trash`. MCP requires
this revision. Each operation refuses stale work. Moving a file preserves
its Rowbin ID, local versions, draft, pending proposals and links. Move
within a volume and keep the format. A duplicate includes the current
working copy and starts its own history. To send a clean file to the
system Trash, use `rowbin trash PATH --confirm`.

Use `list --supported-only` to limit a listing to folders and recognized
formats. `status --metadata-fallback` lets you manage an unreadable document
without opening it. For projects, `project add PROJECT PATH --link` creates a
local reference to an outside file, `--copy` uses the only project root, and
`--copy-to FOLDER` selects one of several roots. `project links PROJECT`
returns the IDs for `project unlink PROJECT FILE_ID`.

### Review a change set from the CLI

Continue the [folder example](#organize-a-working-folder) above. This shell
command prepares two operations. `--file` accepts a JSON file or `-` for
standard input. Local relative paths start in the CLI's working directory.

```sh
./release/rowbin --json changes plan --file - <<'JSON'
{
  "title": "File quarterly sales",
  "operations": [
    { "type": "mkdir", "path": "Reports/Archive" },
    { "type": "move", "path": "Reports/Quarterly.csv", "to": "Reports/Archive/Sales.csv" }
  ]
}
JSON
```

Open the returned `appLink` or find the proposal with `rowbin changes list`.
For CLI review, use the actual ID and version in place of `ID` and `N`.

| What you want to do | Command |
| --- | --- |
| Read the current review | `rowbin --json changes show ID` |
| Save edited review JSON | `rowbin changes revise ID --version N --file review.json` |
| Apply the exact reviewed version | `rowbin changes apply ID --version N --confirm` |
| Decline the pending version | `rowbin changes reject ID --version N` |
| Prepare a review of unfinished work | `rowbin changes remaining ID` |
| Prepare a review of reverse moves | `rowbin changes undo ID` |

Save the output of `show` as `review.json` to correct destinations or set
`selected` to `false`. Preserve row order and source identity. Read the new
version after `revise`. `remaining` and `undo` each require a separate
decision on the returned proposal. Exit code 3 signals a conflict or an
interrupted apply. Check `status` and the per-row results before continuing.

Each set can include 100 file moves or renames and 100 folder creations,
counting required parent folders. Moves must stay on the same volume and
keep their extensions. Occupied names, swaps and overwrites are blocked.
Use individual commands for copies, edits or Trash.

### Manage local version history

Open **Version history** next to Save to compare, pin or restore a saved
version. Restore creates a local version and leaves the original on disk.
Rowbin keeps up to 10 recent versions per file by default. If you already
set a limit, it stays in effect. To keep more history, raise the limit before
your next save. Choose a whole number from 2 to 1,000 in
**Settings → Features → Version history** or set it for this profile from the
command line.

```sh
./release/rowbin versions list Reports/Quarterly.csv
./release/rowbin versions limit 60
```

Reducing the limit trims older versions on each file’s next save. Pins,
active local versions and the bases of ongoing work stay protected. All
files share a 2 GB budget. The oldest unprotected versions can expire sooner
if space runs low. If protected history fills the budget, unpin versions
you no longer need or export a copy.

New saves share unchanged chunks and compress them when that saves space.
Each version can be restored independently, including formatting and other
changes that a text comparison may miss. The history meter counts stored
content and chunk references. Drafts, database indexes and reusable free
pages can make the workspace larger.

<details>
<summary>Analyze Parquet and export a full query result</summary>

```sh
./release/rowbin inspect release/Examples/Orders.parquet --search North --stats Revenue --limit 5
./release/rowbin query --file release/Examples/Orders.parquet \
  "SELECT Region, SUM(Units) AS units FROM data GROUP BY Region ORDER BY Region"
./release/rowbin query --file release/Examples/Orders.parquet \
  "SELECT * EXCLUDE (_row) FROM data WHERE Region = 'North'" --export North.csv
```

`--export` streams all rows returned by the statement to a **new** CSV. A SQL
`LIMIT` still applies. Use `--engine duckdb` to analyze a smaller CSV or TSV.
Join up to 12 CSV, TSV or Parquet sources by repeating `--file` and referring
to `data`, `data2` and so on. In MCP, use `rowbin_inspect`, `rowbin_query` and
`rowbin_create_chart` with shared relative paths. File reads, network access
and extension loading through user SQL are disabled.

</details>

<details>
<summary>Create a chart and search invoices from the terminal</summary>

```sh
./release/rowbin chart create --file release/Examples/Sales.csv \
  --type column --x Quarter --y Revenue --y Cost --aggregation sum \
  --title "Revenue and cost by quarter"
```

Use the chart ID and version returned by the first command. For a project, use
the view and field IDs from `project show`.

```sh
./release/rowbin chart calculation CHART_ID --version 1 --category Q1 --series Revenue
./release/rowbin dataset calculation release/Examples/Orders.parquet --sum Revenue --search North --section review
./release/rowbin project calculation PROJECT_ID --view VIEW_ID --value total
```

If you already indexed the invoices in the app, skip `project create`.

```sh
./release/rowbin project create "Vendor invoices" --root "$PWD/release/Examples/Invoices" --wait
./release/rowbin project search "printer paper"
```

Use `--json` for structured output in scripts. Run `./release/rowbin --help`
to explore the other commands.

</details>

### Repeat a register review

1. Open **Register → Save as workflow** in a project with fields. Check the
   filename and file type filters, destination view, selected fields, required
   values and instructions. Linked fields reuse the register's spreadsheet
   matches. The destination view filters the results after review, so new
   documents can still enter the workflow before they have a team or category.
2. When more documents arrive, choose **Workflows → Run workflow**. Preview
   compares indexed files with this workflow’s last review. Unchanged files
   need no model calls. Spreadsheet-only changes are matched locally.
3. Choose **Review manually**, or select a configured provider and approve
   sending excerpts for extraction. Open the review from the project inbox.
   Choose a filename to preview the document or a quote to verify a suggestion.
   Select the attention count to jump to the first unresolved document, even
   on a later page. Correct the value or skip the document.
4. Check the projected totals and apply the selected changes together.
   **Current view** can differ from **Last review** because an edit can make
   a previously reviewed value stale. Manual corrections stay in place.
   Skipped documents return when they change or you include them explicitly.
   Exports remain a separate action.

Workflows run on demand. A changed source or affected value can invalidate an
open review. Discard it and preview again. If project folders, fields or the
destination view change, check **Repair workflow** before the next run.

<details>
<summary>Use a saved workflow from the CLI</summary>

Use field IDs from `project show`. This example uses the invoice starter.
Pass `--json` for structured responses. Replace the IDs, token and version with
the values returned by the preceding steps.

```sh
rowbin project workflow save PROJECT_ID \
  '{"name":"Monthly invoices","fields":["total","currency"],"prompt":"Read the invoice total and currency."}'
rowbin project workflow list PROJECT_ID
rowbin project workflow show PROJECT_ID WORKFLOW_ID
rowbin project workflow preview PROJECT_ID WORKFLOW_ID
rowbin project workflow run PROJECT_ID WORKFLOW_ID --preview TOKEN --provider PROVIDER_ID
rowbin approve JOB_ID APPROVAL_ID
rowbin job JOB_ID
rowbin project workflow review PROJECT_ID RUN_ID
rowbin project workflow review PROJECT_ID RUN_ID --version 1 \
  --changes '[{"file":"FILE_ID","values":{"currency":"USD"}}]'
rowbin project workflow apply PROJECT_ID RUN_ID --version 2 --confirm
```

The definition also accepts `kind`, `filter` (filename contains), `view`,
`required` (defaults to all selected field IDs) and `shared` (defaults to false).
Save with `--edit WORKFLOW_ID --version N` to update a definition.
Use up to 20 extraction fields and 500 changed documents per review.
Preview and review support `--limit` and `--offset`.

Check the provider request before approving it. Use the completed job's
`result.run` as the run ID. Omit `--provider` to review locally and get a
run ID directly. Use `--retry-skipped` on both preview
and run to include skipped documents. Pass `{"file":"FILE_ID","skip":true}`
in the changes array to skip a document. Review returns a new version after
each edit. Use `review PROJECT_ID RUN_ID --version N --discard` to close a run
without applying it. Use `delete PROJECT_ID WORKFLOW_ID --version N --confirm`
to remove a definition and its pending review while keeping reviewed records.

</details>

<details>
<summary>Ask a connected agent to propose changes</summary>

Enable **Make this workflow available to connected agents** and grant
the connection access to the project. Choose **Copy agent task** in the
preview or ask the agent to use these tools with the project ID.

- `rowbin_project_workflows` lists the workflows shared with the project’s
  connections. `rowbin_project_workflow_preview` takes `workflow` and returns a
  preview token and changed files with eligible fields. Both need project read access.
- Use `rowbin_project_search` and `rowbin_project_passage` to check source text.
  Submit `workflow`, `preview` and `entries` to `rowbin_project_workflow_propose`.
  Each entry needs `file`, `revision`, `field`, `value`, passage `part` and an
  exact supporting `quote`. Include `sheet` and `cell` for spreadsheet evidence.
  To add more entries, include the returned `run` and `version` before local edits.
- Proposing also requires proposal permission. The agent uses its own model and
  returns an `appLink` for local review. These tools cannot approve a batch.
  Changing or revoking the connection closes its pending review.

</details>

### Search a scanned PDF

The [sample report](desktop/tests/fixtures/reader.pdf) mixes embedded text
and scanned pages. Run OCR, then search for a number in the recognized text.

```sh
./release/rowbin ocr "release/Examples/Mixed report.pdf"
./release/rowbin query --file "release/Examples/Mixed report.pdf" \
  "SELECT _row, method FROM data WHERE content LIKE '%5842%'"
```

The match is on **page 2**. The `method` column shows `ocr`, so you know to
check the number against the page image.

### Choose OCR languages

Open **Settings → OCR languages**.
English, Russian, German, French, Spanish, Portuguese, Italian and Ukrainian
are bundled. Rowbin starts with English and adds your system language if its
pack is installed. Select the languages in your documents and click
**Save defaults** to use them in the PDF reader, new projects and CLI.

Search by language name, script or code to find 38 more packs. **Install**
downloads the selected model and checks its SHA-256 digest. Your document
stays on your computer. To work offline, choose **Import local .traineddata
file** and select a compatible Tesseract model.

Use `--languages` to read a bilingual sample without changing your defaults.

```sh
./release/rowbin ocr-packs list
./release/rowbin ocr "release/Examples/Mixed report.pdf" --languages eng,rus
```

To use Greek across documents, run `./release/rowbin ocr-packs install ell`
followed by `./release/rowbin ocr-packs default eng,ell`. Run
`./release/rowbin ocr-packs default --reset` to follow your system language again.

## Privacy and architecture

Editing, search, SQL, charts and OCR run locally. External clients and remote
providers can receive data you share with them. Review the folder, project and
permissions before connecting a client. By default, Rowbin asks for approval
before an agent edits a file, replaces an original or uses a Rowbin AI provider.
Rowbin blocks local commands and calls to other MCP servers by default.
These permissions apply only to Rowbin tools.

```mermaid
flowchart TB
    App["Desktop app"] --> Service["Local Rust service"]
    CLI["rowbin CLI"] --> Service
    Agent["MCP client"] --> MCP["Rowbin MCP server"] --> Service
    Service --> Files["Files and local versions"]
    Service --> Index["SQLite · workspace, search and editable file queries"]
    Service --> Analytics["DuckDB worker · large CSV, TSV and Parquet"]
    Service -.-> Provider["Optional AI provider"]
```

The Rust service checks access, revisions and approvals for all three clients.
There is no account requirement, cloud storage or automatic upload. See
[Architecture](ARCHITECTURE.md) for module boundaries, file operation rules,
recovery and the internal workspace interfaces.

The default profile lives in `~/Library/Application Support/Rowbin` on macOS,
`%LOCALAPPDATA%\Rowbin` on Windows and `~/.local/share/rowbin` on Linux.
For an isolated workspace, set `ROWBIN_HOME` to the same private directory
in every participating process. Use mode `0700` on macOS and Linux.
Saving API keys in the system credential store requires a running Secret
Service on Linux.

## Development

After installing dependencies, use `bun run dev` to launch the desktop app in
development mode. The [short guide](desktop/Start%20here.md) and
[example files](desktop/examples/) ship with this checkout.

<details>
<summary>Repository map and build notes</summary>

| Directory | Contents |
| --- | --- |
| [crates/rowbin](crates/rowbin/) | Rust service, CLI, formats, projects, providers and MCP |
| [crates/transport](crates/transport/) | Local socket protocol and profile location |
| [src-tauri](src-tauri/) | Mac shell, file associations and URL handling |
| [desktop](desktop/) | React editors, project views, integration tests and examples |
| [e2e](e2e/) | Playwright fixtures, accessibility checks and browser tests |
| [scripts/desktop](scripts/desktop/) | OCR runtime, source packaging and release checks |

The desktop build works on its own. If you maintain a separate local manual,
set `ROWBIN_DOCS_DIR` to its absolute directory to include it beside the app.

The Rust build compiles DuckDB and Parquet support from bundled C++ sources.
Allow extra time on the first build. The app and CLI need no DuckDB installation,
server or extension downloads.

The [Sail icon](desktop/icon.svg) supplies the app logo and favicon. Run
`bun run desktop:icons` after changing it to regenerate the macOS icons.

</details>

<details>
<summary>Verification commands</summary>

| Command | Checks |
| --- | --- |
| `bun run quality` | TypeScript, Biome, Rust formatting, sidecar and Clippy |
| `bun run test` | Rust unit tests and integration tests in isolated workspaces |
| `bun run browsers:install` | Install the Playwright browsers |
| `bun run test:e2e` | WebKit and Chromium against the local Rust service |
| `bun run desktop:smoke` | Native window, menus, links and file handling |
| `bun run desktop:opencode` | Installed OpenCode client with a local fixture |
| `bun run desktop:source` | Package source, examples, README assets and tests |
| `cargo run --locked --release -p rowbin --example datasets` | Measure time to first 80 rows, grouped queries, paged calculation evidence and process memory at 100K, 1M and 10M rows |

Run the native smoke test in a graphical session, separately from the release
build. With `codex`, `claude`, `grok`, `agy`, `opencode` and `pi` on PATH,
`ROWBIN_CLIENT_TEST=1 bun run test` checks registration in isolated client homes.
Live provider tests are opt-in and can send data
or consume quota.

</details>

<details>
<summary>Local dataset benchmark</summary>

Run `cargo run --locked --release -p rowbin --example datasets` to generate
synthetic orders and verify the results. Each case starts a new process and
workspace. The first query returns 80 rows. The next three queries group orders
by region and calculate counts and sums. The table shows the median of those
three runs on an Apple M4 Pro. The OS file cache was left enabled.
After measuring the ten-million-row CSV, the benchmark also exports the full
table and verifies the row count and file hash on reopening it. Writing the
full three-column CSV took 1,214 ms after the first read.

| Rows | Source | Engine | First 80 | Group and sum | Peak RSS, main / worker |
| ---: | --- | --- | ---: | ---: | ---: |
| 100,000 | CSV | SQLite | 41 ms | 51 ms | 38 MiB / — |
| 100,000 | CSV | DuckDB | 64 ms | 44 ms | 12 MiB / 40 MiB |
| 100,000 | Parquet | DuckDB | 32 ms | 43 ms | 12 MiB / 37 MiB |
| 1,000,000 | CSV | SQLite | 430 ms | 558 ms | 322 MiB / — |
| 1,000,000 | CSV | DuckDB | 224 ms | 90 ms | 12 MiB / 53 MiB |
| 1,000,000 | Parquet | DuckDB | 53 ms | 46 ms | 12 MiB / 40 MiB |
| 10,000,000 | CSV | DuckDB | 1,897 ms | 564 ms | 12 MiB / 194 MiB |
| 10,000,000 | Parquet | DuckDB | 106 ms | 45 ms | 12 MiB / 41 MiB |

The benchmark measures Rowbin's query path, including file validation and worker
startup. The two memory peaks are measured independently. The ten-million-row
CSV exceeds Rowbin's editable grid limits, so only the DuckDB path runs there.
Timings vary with column count, data types, hardware and cache state.

</details>

### Upgrade notes

**Before your next save**, check your version history limit. Rowbin 0.11.0
changes the default from 30 to 10 versions per file. Explicit limits stay
in effect. If you relied on the old default, run `rowbin versions limit 30`
before saving to avoid trimming older unprotected versions on that file.

Rowbin 0.11.0 keeps workspace protocol 10 and database schema 10. Quit older
windows, CLI clients and MCP servers. Allow five idle minutes for the old
service to exit. Back up the entire closed profile and original files, then
update the app, CLI and MCP server together.

For profiles from 0.8.0 or 0.9.0, the first launch migrates the workspace
in place. Existing grants keep their permissions. Existing snapshots stay
readable in their original format until they expire. The upgrade also
supports the change set and version history previews on schemas 8 and 9.

The workflow feature adds project-owned tables at startup and keeps protocol
and schema 10. The published 0.10.0 build can read applied register values.
To open a workflow review, use a matching service, desktop and CLI with
workflow support. Existing projects start without workflows. Each workflow
requires explicit opt-in for agent access.

The 0.8.0 and 0.9.0 binaries cannot open a schema 10 profile. To roll back,
restore your pre-upgrade backup in a separate profile with the old binaries.
Restoring the profile leaves filesystem moves in place.

To test the migration on macOS, build the CLI and run
`bun scripts/desktop/verify-upgrade.ts /path/to/previous/rowbin [path-to-new-rowbin]`
with the published 0.8.0, 0.9.0 or 0.10.0 CLI. The test upgrades a temporary profile,
applies a reviewed move, checks saved workflow inputs and restores both old
and new versions after restart.

### Contributing

To report a problem, include the file type, operating system and version, steps to reproduce
and expected result. Use a small synthetic file and remove private paths or
credentials. For code changes, add a regression test and run `bun run quality`
and `bun run test`. For UI changes, also run `bun run test:e2e`.

To compare history storage and timings on macOS, build the release CLI with
`cargo build --release --locked -p rowbin` and run
`bun scripts/desktop/benchmark-versions.ts /path/to/previous/0.9.0/rowbin`.
It creates 30 versions of a 10 MiB text file with single-byte edits, then
restores ten versions. Each build uses its own temporary profile.

### Packaging Linux and Windows

Use a native x64 checkout with Bun, Rust, CMake and the platform prerequisites
in the [package workflow](.github/workflows/ports.yml). Windows requires
Visual Studio C++ build tools and the VBScript feature for MSI packaging.
Run `bun install --frozen-lockfile` and `bun scripts/desktop/port-build.ts`.
Find the downloads in `target/port-downloads/`. The workflow installs the generated
packages on disposable runners and verifies both installed and portable builds.

### Releasing

Use Conventional Commit PR titles under 72 characters. Types are `feat`, `fix`,
`perf`, `docs`, `refactor`, `test`, `build`, `ci`, `chore` and `revert`.
Use `!` for breaking changes, for example `feat(cli)!: rename the export flag`.
Document schema or protocol changes under **Upgrade notes**. Merged PRs are
labeled from their titles. Apply `security` manually when appropriate.
`chore(release)` or `ignore-for-release` hides a PR from generated notes.

1. Run `bun run release:version X.Y.Z` (or `X.Y.Z-rc.N`). Commit the manifest
   and lockfile changes together. Run `bun run quality` and `bun run test`.
2. After merging to `main`, check the release labels and run **Desktop release**
   manually for a packaging rehearsal. Manual runs upload test artifacts and
   one `SHA256SUMS` covering all nine versioned downloads. They never publish.
   For a local rehearsal use a clean checkout, `bun run build` and
   `bun run release:assets`. Check `target/downloads/` and run
   `bun run desktop:smoke` separately in a graphical session.
3. Tag the verified commit with `git tag -a vX.Y.Z COMMIT -m "Release vX.Y.Z"`
   and push only that tag with `git push origin refs/tags/vX.Y.Z`. Check the
   workflow and the [release](https://github.com/rowbinapp/rowbin/releases).
   Only the highest stable release becomes Latest. Rerun failed jobs to resume
   a draft. Fix a published version with a new tag.

## License

Rowbin is available under the [MIT License](LICENSE). The embedded model catalog
has its [own license](crates/rowbin/catalog/LICENSE). Local builds include
third-party notices in `release/Notices.txt`.
