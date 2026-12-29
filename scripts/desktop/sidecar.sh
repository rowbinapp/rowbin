#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
bash scripts/desktop/pdf-runtime.sh
mkdir -p src-tauri/binaries
triple=$(rustc -vV | awk '/^host:/ { print $2 }')
dest="src-tauri/binaries/rowbin-$triple"
profile=${1:-debug}
if [[ "$profile" == release ]]; then
  cargo build --locked --release -p rowbin
else
  cargo build --locked -p rowbin
fi
# Replace the executable atomically in case a dev service is already running.
if ! cmp -s "target/$profile/rowbin" "$dest"; then
  cp "target/$profile/rowbin" "$dest.tmp"
  mv "$dest.tmp" "$dest"
fi
