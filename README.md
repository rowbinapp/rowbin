<div align="center">
  <img src="src-tauri/icons/icon.png" width="112" height="112" alt="Sail, the Rowbin icon" />
  <h1>Rowbin</h1>
  <p><strong>A local workspace for documents, data, and AI&nbsp;agents.</strong></p>
  <p>
    <a href="#quick-start"><img src="assets/readme/mac.svg" alt="macOS 14+ on Apple Silicon" /></a>
    <a href="#development"><img src="assets/readme/rust.svg" alt="Rust 1.97 or later" /></a>
    <a href="#mcp-server"><img src="assets/readme/mcp.svg" alt="MCP server" /></a>
    <a href="#license"><img src="assets/readme/license.svg" alt="MIT license" /></a>
  </p>
  <p>
    <a href="#overview">Overview</a> ·
    <a href="#quick-start">Quick start</a> ·
    <a href="#features">Features</a> ·
    <a href="#integrations">Integrations</a> ·
    <a href="#development">Development</a> ·
    <a href="#license">License</a>
  </p>
</div>

![Rowbin plotting quarterly revenue and cost from 12 monthly rows in Sales.csv](assets/readme/quarterly-sales.png)

## Overview

Rowbin brings a document editor, spreadsheets and SQL together on your computer.
Chart quarterly sales, trace a charge back to an invoice or search a scanned
report. All three work offline.

Work in the desktop app, run queries from the [CLI](#command-line) or
[connect an agent](#mcp-server) to a folder you choose. When an agent proposes
edits, compare them with the original and decide what to keep.

## Quick start

[Download the latest release](https://github.com/rowbinapp/rowbin/releases/latest)
for **Apple Silicon running macOS 14 or later**. Choose the portable ZIP for
the app, CLI and examples. Keep `rowbin` beside `Rowbin.app` and run the examples
from the extracted folder without the `release/` prefix. The PKG installs
`/Applications/Rowbin.app` and `/usr/local/bin/rowbin`.

Compare the checksum of the file you download with `SHA256SUMS` using
`shasum -a 256 filename`. The app is ad hoc signed,
the installer is unsigned and neither is notarized. If macOS blocks the
download, build from source.

### Linux and Windows previews

The first release, v0.7.0, supports Mac only. Subsequent releases include the
following packages after they pass the native installation tests.

| System | Installer | Portable | CLI |
| --- | --- | --- | --- |
| Linux x64 | DEB for Debian-based distributions with WebKitGTK 4.1 | AppImage, mark executable first | `rowbin` or `./Rowbin.AppImage --cli` |
| Windows x64 | Per-user setup EXE | Extract the ZIP and launch `rowbin-desktop.exe` | `rowbin.exe` beside the desktop executable |

Windows builds are unsigned and require WebView2. Compare the download with
`SHA256SUMS` using `Get-FileHash` on Windows or `sha256sum` on Linux.
On both systems, use Ctrl in place of ⌘ in the examples. The CLI includes the
MCP server and bundled PDF/OCR runtime. Use the system credential store for
saved API keys. Linux requires a running Secret Service for this feature.
The default profiles are `~/.local/share/rowbin` and `%LOCALAPPDATA%\Rowbin`.

### Build from source

You'll need an **Apple Silicon Mac running macOS 14 or later**, Xcode Command
Line Tools with Swift, CMake, Rust 1.97+ with Clippy and rustfmt, and Bun.
The first build downloads dependencies and verifies the checksums of the PDF
and OCR components.

```sh
git clone https://github.com/rowbinapp/rowbin.git
cd rowbin
bun install --frozen-lockfile
bun run build
open release/Rowbin.app
```

Choose **Continue offline**. You can try the examples without a model account.
The build puts the app, CLI, sample files and installer in `release/`.

### Recreate the chart

1. Open `release/Examples/Sales.csv`. The [sample data](desktop/examples/Sales.csv)
   contains one row per month.
2. Press **⌘J** and choose **Create chart**. Select **Column**, set **Category**
   to **Quarter** and set **Aggregation** to **Sum**.
3. Select **Revenue** and **Cost** under **Values**. Switch to **Data** to check
   the totals. Q1 revenue is **62,750** (18,400 + 20,750 + 23,600).
4. Choose **Save chart**. You can reopen the chart, preview a refresh when the
   source changes, or export it as PNG or SVG.

## Features

### Find a number in its original document

Choose **Home → New project** and select `release/Examples/Invoices`. Once
indexing finishes, press **⌘K**, search for `printer paper` and select the
match. Choose **Open source** to jump to line 7 of [Cedar.txt](desktop/examples/Invoices/Cedar.txt).
The next line gives the invoice total of **$225**.

![Source preview highlighting “Printer paper and envelopes” on line 7 of Cedar.txt in the Vendor invoices project](assets/readme/invoice-evidence.png)

- **Build a register.** Each document gets a row. Add fields, check extracted
  values against their source, and save filtered or grouped views. In the example
  above, [Teams.csv](desktop/examples/Invoices/Teams.csv) maps invoices to teams.
- **Reconcile invoices.** Review matches before calculating totals. Project SQL
  uses reviewed field values and manual corrections. Export the register to
  CSV, TSV or XLSX.
- **Research scanned documents.** Run optical character recognition (OCR)
  locally, search the text and return to the page to check a quote. Try the
  [scanned PDF example](#search-a-scanned-pdf) without an AI provider.
- **Reuse a workflow.** Put notes, checklists, views and charts on a project page.
  Save repeated instructions as templates for contextual actions.

### Supported files

| Files | Desktop | Read-only SQL | Save or export |
| --- | --- | --- | --- |
| DOCX | Edit rich text | Paragraphs | DOCX |
| XLSX | Edit worksheets | Sheet or range | XLSX |
| CSV, TSV | Edit, filter and chart rows | Table or range | CSV or TSV |
| Markdown | Edit and preview side by side | Lines | Markdown |
| Plain text | Edit text | Lines | Text |
| PDF | Read, search and run OCR | Pages with text and OCR metadata | Original or searchable PDF, text or Markdown |

SQL runs on the selected data. Use `_row` to trace a result to its source row,
paragraph, line or page. For documents, `content` holds the text.

## Integrations

An external agent can call Rowbin tools through the **Model Context Protocol
(MCP)**. A **provider** runs AI actions you start inside Rowbin. You can use
either connection independently, or leave both disconnected.

### MCP server

1. Open **MCP access → Share folder**. Select Codex, Claude Code or **Other MCP
   client** and choose a folder. For a first run, share only `release/Examples`.
2. Select any projects the client needs and check the permissions. Choose
   **Review access**. For Codex or Claude Code, select **Install and verify**.
   For other clients, select **Create connection** and copy the configuration.
3. Ask the client to try the task below. Open **Agent Activity** with **⇧⌘J**
   to see the calls, or go to **Review inbox** for pending decisions.

> Inspect Sales.csv and calculate revenue by quarter. Show the SQL you used,
> create a column chart for review and give me the Rowbin link to the draft.

| Task | Example tools |
| --- | --- |
| Inspect a file or recognize scanned pages | `rowbin_inspect`, `rowbin_ocr` |
| Calculate totals or propose new columns | `rowbin_query`, `rowbin_enrich` |
| Propose an edit or a chart | `rowbin_propose`, `rowbin_create_chart` |
| Locate and verify project evidence | `rowbin_project_search`, `rowbin_project_passage` |

Available tools depend on the scope and permissions. For example, to enrich only
a subset of rows, an agent can select `_row` with `rowbin_query` and `selectFor`,
then pass the resulting `selectionId` to `rowbin_enrich`.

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

This configuration fixes the root in the client. Use **MCP access** for a
connection you can revoke from Rowbin.

</details>

### Review an agent's work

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

Choose **Connect AI** if you want to ask questions, extract fields or enrich a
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

<details>
<summary>Create a chart and search invoices from the terminal</summary>

```sh
./release/rowbin chart create --file release/Examples/Sales.csv \
  --type column --x Quarter --y Revenue --y Cost --aggregation sum \
  --title "Revenue and cost by quarter"
```

If you already indexed the invoices in the app, skip `project create`.

```sh
./release/rowbin project create "Vendor invoices" --root "$PWD/release/Examples/Invoices" --wait
./release/rowbin project search "printer paper"
```

Use `--json` for structured output in scripts. Run `./release/rowbin --help`
to explore the other commands.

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

## Privacy and architecture

Editing, search, SQL, charts and OCR run locally. External clients and remote
providers can receive data you share with them. Review the folder, project and
permissions before connecting a client. By default, a connection created in
**MCP access** allows reads and proposals. Rowbin asks for approval before
the client edits a file directly, replaces an original or uses a model.

```mermaid
flowchart TB
    App["Mac app"] --> Service["Local Rust service"]
    CLI["rowbin CLI"] --> Service
    Agent["MCP client"] --> MCP["Rowbin MCP server"] --> Service
    Service --> Files["Files and local versions"]
    Service --> Index["Project index and SQL"]
    Service -.-> Provider["Optional AI provider"]
```

The Rust service checks access, revisions and approvals for all three clients.
The default profile lives in `~/Library/Application Support/Rowbin`. For an
isolated workspace, set `ROWBIN_HOME` to the same private directory (mode `0700`)
in every participating process.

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

Run the native smoke test in a graphical session, separately from the release
build. With Codex and Claude Code installed, `ROWBIN_CLIENT_TEST=1 bun run test`
also checks client registration. Live provider tests are opt-in and can send data
or consume quota.

</details>

### Contributing

To report a problem, include the file type, macOS version, steps to reproduce
and expected result. Use a small synthetic file and remove private paths or
credentials. For code changes, add a regression test and run `bun run quality`
and `bun run test`. For UI changes, also run `bun run test:e2e`.

### Packaging Linux and Windows

Use a native x64 checkout with Bun, Rust, CMake and the platform prerequisites
in the [package workflow](.github/workflows/ports.yml). Windows requires
Visual Studio C++ build tools. Run `bun install --frozen-lockfile` and
`bun scripts/desktop/port-build.ts`. The workflow installs the generated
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
   manually for a packaging rehearsal. Manual runs only upload test artifacts.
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
