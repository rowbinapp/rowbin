#!/bin/bash
# Package a freshly built checkout. Never upload the local release directory.
set -euo pipefail
cd "$(dirname "$0")/../.."
git diff --exit-code HEAD --quiet || { echo "Release requires clean tracked files." >&2; exit 1; }
version=$(plutil -extract version raw -o - src-tauri/tauri.conf.json)
names=$(bun scripts/desktop/release.ts assets)
pkg=$(plutil -extract mac.pkg raw -o - - <<< "$names")
dmg=$(plutil -extract mac.dmg raw -o - - <<< "$names")
zip=$(plutil -extract mac.portable raw -o - - <<< "$names")
archive=$(plutil -extract mac.source raw -o - - <<< "$names")
portable=${zip%.zip}
source=${archive%.tar.gz}
(cd release && shasum -a 256 -c SHA256SUMS)
stage=$(mktemp -d "$PWD/target/package.XXXXXX")
trap 'rm -rf "$stage"' EXIT
out="$stage/downloads"
mkdir -p "$out" "$stage/$portable/Examples"
cp "release/$dmg" "release/$pkg" "$out/"
ditto release/Rowbin.app "$stage/$portable/Rowbin.app"
cp release/rowbin release/Notices.txt "desktop/Start here.md" "$stage/$portable/"
# Use only the shipped examples. Local builds preserve edits in release/Examples.
git archive HEAD:desktop/examples | tar -xf - -C "$stage/$portable/Examples"
cp desktop/tests/fixtures/reader.pdf "$stage/$portable/Examples/Mixed report.pdf"
cp desktop/tests/fixtures/Orders.parquet "$stage/$portable/Examples/Orders.parquet"
cp desktop/tests/fixtures/languages.pdf "$stage/$portable/Examples/OCR languages.pdf"
printf 'Company,Country,Product\nAlder,DE,Bread\nOrbit,GB,Meters\nLinden,DE,Flour\n' > "$stage/$portable/Examples/Suppliers.csv"
ditto -c -k --norsrc --keepParent "$stage/$portable" "$out/$zip"
ditto -x -k "$out/$zip" "$stage/check"
unpacked="$stage/check/$portable"
codesign --verify --deep --strict "$unpacked/Rowbin.app"
cmp "$unpacked/Examples/Orders.parquet" desktop/tests/fixtures/Orders.parquet
cmp "$unpacked/rowbin" "$unpacked/Rowbin.app/Contents/MacOS/rowbin"
test "$("$unpacked/rowbin" --version)" = "rowbin $version"
bun scripts/desktop/verify-release.ts "$unpacked/rowbin"
bun run desktop:source
cp "release/$archive" "$out/"
tar xzf "$out/$archive" -C "$stage"
mkdir "$stage/expected"
git archive HEAD | tar -xf - -C "$stage/expected"
diff -qr "$stage/expected" "$stage/$source"
(cd "$out" && shasum -a 256 "$dmg" "$pkg" "$zip" "$archive" > SHA256SUMS && shasum -a 256 -c SHA256SUMS)
if [[ -d target/downloads ]]; then mv target/downloads "$stage/previous"; fi
mv "$out" target/downloads
