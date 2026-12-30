# Rowbin desktop

This repository contains the Rust workspace, native Mac shell, frontend and browser
tests. Use the root Bun and Cargo lockfiles. The manual and roadmap live in a
separate, local-only `rowbin-docs` repository. Desktop builds must work without it.

## Project memory (Hindsight)

Use the `hindsight` MCP server at `hindsight.traivy.stream` with `bank_id="rowbin"`
on every call. If unavailable, continue locally and report any missed update.
Never fall back to another bank.

- Before substantial work, use `recall` with a focused question about the affected
  feature or decision. Check results against current instructions, code and tests.
- Before finishing, record verified decisions, workflow changes or fixes that
  prevent recurring mistakes. Skip routine edits and unchanged facts.
- Reuse one `document_id` per topic, such as `desktop-agent-tools`. Read the current
  note with `get_document` before revising it. Use `sync_retain` to write the full
  updated summary with the rationale, a verification step and a repo-relative
  path or commit. Preserve still-valid facts. Check the result with `recall`.
- Keep both queries and notes free of secrets, personal data, user files, raw
  prompts, logs, source code and the contents of `rowbin-docs`.

## Development

- Run `bun install --frozen-lockfile` and `bun run dev` from this directory.
- Keep file operations, revision checks, approvals and authorization in the Rust
  service. Desktop, CLI and MCP clients use the same transport.
- See [ARCHITECTURE.md](ARCHITECTURE.md) for the module boundaries. Add file
  actions to the registry in `crates/rowbin/src/files/mod.rs` and cover all
  three clients in the file integration and browser tests. Local project
  links and workspace events must stay private to the profile.
- For protocol or workspace migrations, update the upgrade notes and run
  `scripts/desktop/verify-upgrade.ts` with the previous and current CLIs on
  a disposable profile. The script creates and removes that profile itself.
- Use the existing project and file fixtures in `desktop/tests` and `e2e`.
  Run `bun run quality` and `bun run test` for product changes.
  For UI changes also run `bun run test:e2e`. Native and packaging checks are
  described in [README.md](README.md).
- Use temporary profiles in tests. Keep credentials, local databases, user files,
  generated outputs and browser traces outside version control.
- Update the manual when changing user-facing commands or workflows. Keep the
  product version aligned across the Cargo workspace, Tauri and package.json.
