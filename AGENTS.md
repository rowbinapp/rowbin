# Rowbin desktop

This repository contains the Rust workspace, native Mac shell, frontend and browser
tests. Use the root Bun and Cargo lockfiles. The separate `rowbin-docs` repository
holds the manual and product roadmap. Keep desktop builds independent of it.

## Development

- Run `bun install --frozen-lockfile` and `bun run dev` from this directory.
- Keep file operations, revision checks, approvals and authorization in the Rust
  service. Desktop, CLI and MCP clients use the same transport.
- Use the existing project and file fixtures in `desktop/tests` and `e2e`.
  Run `bun run quality` and `bun run test` for product changes.
  For UI changes also run `bun run test:e2e`. Native and packaging checks are
  described in [README.md](README.md).
- Use temporary profiles in tests. Keep credentials, local databases, user files,
  generated outputs and browser traces outside version control.
- Update the manual when changing user-facing commands or workflows. Keep the
  product version aligned across the Cargo workspace, Tauri and package.json.
