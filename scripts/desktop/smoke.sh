#!/bin/bash
# Build a test-only app outside release/. Only this build can close its own
# native window via JavaScript to exercise the real close-request path.
set -euo pipefail
cd "$(dirname "$0")/../.."
bash scripts/desktop/sidecar.sh release
bunx --no-install tauri build --bundles app --no-sign --config '{
  "identifier":"app.rowbin.desktop.tests",
  "build":{
    "frontendDist":"../target/native-dist",
    "beforeBuildCommand":"bun run desktop:frontend --mode desktop_native_test --outDir ../target/native-dist --emptyOutDir"
  },
  "app":{"security":{"capabilities":["desktop",{"identifier":"smoke","windows":["main"],"permissions":["core:window:allow-close"]}]}}
}'
bash scripts/desktop/package-pdf.sh target/release/bundle/macos/Rowbin.app
codesign --force --sign - target/release/bundle/macos/Rowbin.app
bun scripts/desktop/smoke.ts
