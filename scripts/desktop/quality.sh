#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."

bun run desktop:typecheck
bun run lint
cargo fmt --check --all

echo "Building the CLI and PDF/OCR runtime"
bash scripts/desktop/sidecar.sh

# Including Tauri changes the features of DuckDB's build dependencies.
# Lint the shell separately so Clippy reuses the CLI's bundled DuckDB build.
check_rust_targets() {
  cargo clippy --locked --all-targets "$@" -- -D warnings
}
echo "Running Clippy on the workspace and desktop shell separately"
check_rust_targets --workspace --exclude rowbin-desktop
check_rust_targets --package rowbin-desktop
