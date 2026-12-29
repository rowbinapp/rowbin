#!/bin/bash
set -euo pipefail
app=$1
for folder in MacOS Frameworks Resources; do
  ditto "target/pdf-runtime/$folder" "$app/Contents/$folder"
done
codesign --force --sign - "$app/Contents/MacOS/tesseract"
codesign --force --sign - "$app/Contents/Frameworks/libpdfium.dylib"
