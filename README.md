# Rowbin desktop

Rowbin is a local workspace for documents and data on Apple Silicon Macs. A Rust
service powers the desktop app, the `rowbin` CLI and an MCP server. Open DOCX, XLSX,
Markdown, text, CSV and TSV, read PDFs with offline OCR, and turn folders into
searchable projects. Review proposals against the source and choose when to
replace an original.

[Try the examples](desktop/Start%20here.md) · [License](LICENSE)

## Build from this repository

Use macOS 14 or later on Apple Silicon with Xcode Command Line Tools, Swift, CMake,
Rust 1.97 or newer, Clippy, rustfmt and Bun. Run all commands from this checkout.
The first build fetches checksum-pinned PDF and OCR dependencies. No other checkout,
hosted API or model account is required.

```sh
bun install --frozen-lockfile
bun run dev
```

For the desktop bundle and CLI, run the following.

```sh
bun run build
open release/Rowbin.app
./release/rowbin --version
./release/rowbin inspect release/Examples/Sales.csv
```

The build writes the app, CLI, installer, examples and notices to `release/`.
It verifies the installer payload without installing it. The app has an ad hoc
signature. The installer is unsigned. Apple notarization is pending.
Keep the portable CLI next to the app so it can locate the bundled OCR runtime.

## Connect an agent

Open **MCP access** in Rowbin, choose a folder, review permissions and register your
client. For a client with a fixed folder root, the following starts a stdio server
for the sample files.

```sh
./release/rowbin mcp serve --root "$PWD/release/Examples"
```

MCP tools use the `rowbin_` prefix. A `rowbin://` link opens a source, chart,
review or activity entry in the same local profile. It grants no additional access.
Local editing, SQL, search and OCR work offline. Check what a chosen agent or remote
provider can receive before sharing a folder.

## Development and verification

| Command | Purpose |
| --- | --- |
| `bun run quality` | TypeScript, Biome, Rust formatting, sidecar and Clippy |
| `bun run test` | Rust unit tests and desktop integration tests using isolated workspaces |
| `bun run browsers:install` | Install the Playwright browsers for this checkout |
| `bun run test:e2e` | Run WebKit and Chromium against the local Rust service |
| `bun run desktop:smoke` | Exercise the native Mac window, menus, links and file handling in a test app |
| `bun run desktop:opencode` | Check an installed OpenCode client against a local fixture |
| `bun run desktop:source` | Package the source tree, tests and lockfiles in `release/` |

The GUI smoke test uses a graphical session. Run it separately from the release
build because both use the Tauri output directory. Additional registration checks
run with `ROWBIN_CLIENT_TEST=1 bun run test` when Codex and Claude Code are installed.
Only enable live provider tests deliberately. They can send data and consume quota.

| Directory | Contents |
| --- | --- |
| `crates/rowbin/` | Rust service, CLI, file handling, providers, projects and MCP |
| `crates/transport/` | Local socket protocol and workspace location |
| `src-tauri/` | Native Mac shell, file associations, icon and URL scheme |
| `desktop/` | React editors, project views, integration tests and sample files |
| `e2e/` | Browser fixtures, accessibility checks and Playwright tests |
| `scripts/desktop/` | OCR runtime, packaging and release checks |

The default profile is `~/Library/Application Support/Rowbin`. For isolated testing,
set `ROWBIN_HOME` to a private directory with mode 0700 in every participating process.

The **Sail** icon in `desktop/icon.svg` supplies the wordmark and favicon. After a
change, run `bun run desktop:icons` to regenerate the macOS icons in `src-tauri/icons/`.

## Documentation

The independent `rowbin-docs` repository contains the desktop manual, competitive
review and roadmap. If it is at `../../rowbin-docs` relative to this checkout,
the build includes the manuals beside the app. Set `ROWBIN_DOCS_DIR` to use another
location. The short guide and examples are part of this repository.
