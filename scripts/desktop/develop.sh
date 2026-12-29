#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
bash scripts/desktop/sidecar.sh
exec bunx --no-install tauri dev
