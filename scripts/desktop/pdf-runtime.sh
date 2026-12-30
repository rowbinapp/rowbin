#!/bin/bash
# Fetch only at build time. Pin every executable, source archive and language pack.
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p target/pdf-build/tessdata
root=$PWD
cd target/pdf-build
manifest="$root/scripts/desktop/pdf-assets.sha256"
fetch() {
  local file=$1 url=$2 digest
  digest=$(awk -v file="$file" '$2 == file {print $1}' "$manifest")
  test -n "$digest"
  if [[ -f "$file" ]] && echo "$digest  $file" | shasum -a 256 -c - >/dev/null 2>&1; then return; fi
  /usr/bin/curl --retry 3 -fsSL "$url" -o "$file.tmp"
  echo "$digest  $file.tmp" | shasum -a 256 -c -
  mv "$file.tmp" "$file"
}
fetch leptonica.tgz https://codeload.github.com/DanBloomberg/leptonica/tar.gz/refs/tags/1.87.0
fetch tesseract.tgz https://codeload.github.com/tesseract-ocr/tesseract/tar.gz/refs/tags/5.5.6
fetch pdfium.tgz https://github.com/bblanchon/pdfium-binaries/releases/download/chromium/8230/pdfium-mac-arm64.tgz
packs=https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd
fetch tessdata.LICENSE "$packs/LICENSE"
bundled=()
for pack in eng rus deu fra spa por ita ukr osd; do
  fetch "tessdata/$pack.traineddata" "$packs/$pack.traineddata"
  bundled+=("tessdata/$pack.traineddata")
done
stamp=$(cat "$manifest" "$root/scripts/desktop/ocr-build.sh" "$root/scripts/desktop/pdf-runtime.sh" | shasum -a 256)
out="$root/target/pdf-runtime"
if [[ -x "$out/MacOS/tesseract" && -f "$out/Frameworks/libpdfium.dylib" && -f "$out/.stamp" ]] && [[ "$(cat "$out/.stamp")" == "$stamp" ]] && (cd "$out" && shasum -a 256 -c manifest >/dev/null); then exit 0; fi

mkdir -p pdfium
tar xzf pdfium.tgz -C pdfium
tar xzf leptonica.tgz
tar xzf tesseract.tgz
if ! bash "$root/scripts/desktop/ocr-build.sh" >compile.log 2>&1; then tail -60 compile.log; exit 1; fi
staging=$(mktemp -d "$PWD/runtime.XXXXXX")
trap 'rm -rf "$staging"' EXIT
mkdir -p "$staging"/{MacOS,Frameworks,Resources/{tessdata,licenses}}
cp static/bin/tesseract "$staging/MacOS/"
cp pdfium/lib/libpdfium.dylib "$staging/Frameworks/"
# Catalog refreshes can leave optional languages in the build cache.
cp "${bundled[@]}" tesseract-5.5.6/tessdata/pdf.ttf "$staging/Resources/tessdata/"
cp -R pdfium/licenses "$staging/Resources/licenses/PDFium"
cp pdfium/LICENSE "$staging/Resources/licenses/pdfium-binaries.txt"
cp tesseract-5.5.6/LICENSE "$staging/Resources/licenses/tesseract.txt"
cp leptonica-1.87.0/leptonica-license.txt tessdata.LICENSE "$staging/Resources/licenses/"
cp "$root/crates/rowbin/catalog/LICENSE" "$staging/Resources/licenses/models.dev.txt"
for f in "$staging/MacOS/tesseract" "$staging/Frameworks/libpdfium.dylib"; do
  if otool -L "$f" | grep -qE '(/usr/local|/opt/homebrew)/'; then echo "External library in $f" >&2; exit 1; fi
  codesign -f -s - "$f"
done
"$staging/MacOS/tesseract" --tessdata-dir "$staging/Resources/tessdata" --list-langs
(cd "$staging" && shasum -a 256 MacOS/* Frameworks/* Resources/tessdata/* > manifest)
echo "$stamp" > "$staging/.stamp"
if [[ -d "$out" ]]; then mv "$out" "$staging.old"; fi
mv "$staging" "$out"
rm -rf "$staging.old"
