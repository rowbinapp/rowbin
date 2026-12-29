#!/bin/bash
# Local Apple Silicon package. This script never installs or publishes anything.
set -euo pipefail
cd "$(dirname "$0")/../.."
triple=$(rustc -vV | awk '/^host:/ { print $2 }')
if [[ "$triple" != "aarch64-apple-darwin" ]]; then
  echo "Build the desktop package on an Apple Silicon Mac." >&2
  exit 1
fi
version=$(plutil -extract version raw -o - src-tauri/tauri.conf.json)
names=$(bun scripts/desktop/release.ts assets)
pkg=$(plutil -extract mac.pkg raw -o - - <<< "$names")
dmg=$(plutil -extract mac.dmg raw -o - - <<< "$names")
mkdir -p release target
bash scripts/desktop/sidecar.sh release
bunx --no-install tauri build --bundles app --no-sign
app=target/release/bundle/macos/Rowbin.app
bash scripts/desktop/package-pdf.sh "$app"
cli="$app/Contents/MacOS/rowbin"
cmp -s target/release/rowbin "$cli" || {
  echo "The bundled CLI differs from the release build. Stop concurrent development builds and retry." >&2
  exit 1
}
bun scripts/desktop/notices.ts "$app/Contents/Resources/Notices.txt"
codesign --force --sign - --identifier app.rowbin.cli "$cli"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
"$cli" --version

stage=$(mktemp -d "$PWD/target/rowbin-pkg.XXXXXX")
trap 'rm -rf "$stage"' EXIT
payload="$stage/root"
mkdir -p "$payload/Applications" "$payload/usr/local/bin"
ditto "$app" "$payload/Applications/Rowbin.app"
ln -s /Applications/Rowbin.app/Contents/MacOS/rowbin "$payload/usr/local/bin/rowbin"
pkgbuild --analyze --root "$payload" "$stage/components.plist"
plutil -replace 0.BundleIsRelocatable -bool NO "$stage/components.plist"
pkgbuild --root "$payload" --component-plist "$stage/components.plist" --identifier app.rowbin.desktop.local --version "$version" --install-location / "$stage/Rowbin.pkg"
cat > "$stage/Distribution" <<XML
<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
  <title>Rowbin</title>
  <options hostArchitectures="arm64" customize="never" require-scripts="false"/>
  <allowed-os-versions><os-version min="14.0"/></allowed-os-versions>
  <choices-outline><line choice="rowbin"/></choices-outline>
  <choice id="rowbin" visible="false"><pkg-ref id="app.rowbin.desktop.local"/></choice>
  <pkg-ref id="app.rowbin.desktop.local" version="$version">Rowbin.pkg</pkg-ref>
</installer-gui-script>
XML
productbuild --distribution "$stage/Distribution" --package-path "$stage" "$stage/$pkg"
# Validate the package payload before marking it ready for local use.
pkgutil --expand-full "$stage/$pkg" "$stage/check"
check="$stage/check/Rowbin.pkg/Payload"
codesign --verify --deep --strict "$check/Applications/Rowbin.app"
test "$(plutil -extract CFBundleURLTypes.0.CFBundleURLSchemes.0 raw -o - "$check/Applications/Rowbin.app/Contents/Info.plist")" = rowbin
bun scripts/desktop/verify-release.ts "$check/Applications/Rowbin.app/Contents/MacOS/rowbin"
test "$(readlink "$check/usr/local/bin/rowbin")" = /Applications/Rowbin.app/Contents/MacOS/rowbin

# Tauri's initial app still lacks the PDF/OCR runtime, notices and final signature.
mkdir "$stage/image"
ditto "$app" "$stage/image/Rowbin.app"
ln -s /Applications "$stage/image/Applications"
hdiutil create -volname Rowbin -fs HFS+ -format UDZO -srcfolder "$stage/image" "$stage/$dmg"
hdiutil verify "$stage/$dmg"
(
  # macOS can reject mount points on external volumes hosting the checkout.
  mount=$(mktemp -d /private/tmp/rowbin-dmg.XXXXXXXX)
  trap 'rmdir "$mount"' EXIT
  hdiutil attach -readonly -nobrowse -mountpoint "$mount" "$stage/$dmg"
  trap 'hdiutil detach "$mount" || hdiutil detach -force "$mount"; rmdir "$mount"' EXIT
  test "$(readlink "$mount/Applications")" = /Applications
  codesign --verify --deep --strict "$mount/Rowbin.app"
  cmp "$cli" "$mount/Rowbin.app/Contents/MacOS/rowbin"
  test "$("$mount/Rowbin.app/Contents/MacOS/rowbin" --version)" = "rowbin $version"
)
if [[ -d release/Rowbin.app ]]; then
  mv release/Rowbin.app "$stage/previous.app"
fi
mv "$payload/Applications/Rowbin.app" release/Rowbin.app
# Replacing a file in place can preserve its old uppercase name on APFS.
for file in "$pkg" "$dmg"; do
  if [[ -f "release/$file" ]]; then mv "release/$file" "$stage/previous-$file"; fi
  mv "$stage/$file" "release/$file"
done
cp "$cli" release/rowbin
cp "$app/Contents/Resources/Notices.txt" release/Notices.txt
mkdir -p release/Examples/Invoices
for name in Cedar.txt Harbor.md Linden.txt Willow.md Teams.csv; do
  destination="release/Examples/Invoices/$name"
  if [[ ! -e "$destination" ]]; then cp "desktop/examples/Invoices/$name" "$destination"; fi
done
cp "desktop/Start here.md" release/
# Full manuals are optional. Building from a single checkout must work.
manuals=${ROWBIN_DOCS_DIR:-../../rowbin-docs}
if [[ -f "$manuals/DESKTOP.md" ]]; then
  mkdir -p release/docs
  cp "$manuals/DESKTOP.md" "$manuals/MIGRATION.md" release/
  cp "$manuals/docs/rowbin-0.7-competitive-review.md" "$manuals/docs/rowbin-roadmap.md" release/docs/
fi
cp desktop/tests/fixtures/reader.pdf "release/Examples/Mixed report.pdf"
if [[ ! -e release/Examples/Orders.parquet ]]; then cp desktop/tests/fixtures/Orders.parquet release/Examples/Orders.parquet; fi
cp desktop/tests/fixtures/languages.pdf "release/Examples/OCR languages.pdf"
# Leave a user's edited example alone on a rebuild.
for name in Sales.csv "Spring plan.md"; do
  if [[ ! -e "release/Examples/$name" ]]; then cp "desktop/examples/$name" "release/Examples/$name"; fi
done
if [[ ! -e release/Examples/Suppliers.csv ]]; then
  printf 'Company,Country,Product\nAlder,DE,Bread\nOrbit,GB,Meters\nLinden,DE,Flour\n' > release/Examples/Suppliers.csv
fi
(cd release && shasum -a 256 "$dmg" "$pkg" rowbin > SHA256SUMS)
echo "Ready in $PWD/release"
