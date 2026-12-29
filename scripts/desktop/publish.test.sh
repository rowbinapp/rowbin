#!/bin/bash
# Exercise publication with synthetic packages in an isolated repository.
set -euo pipefail
export GH_REPO=example/rowbin TAG=v0.8.0
export MOCK
MOCK=$(mktemp -d)
trap 'rm -rf "$MOCK"' EXIT
export GITHUB_STEP_SUMMARY="$MOCK/summary"
mkdir -p "$MOCK/repo/scripts/desktop" "$MOCK/repo/src-tauri" "$MOCK/repo/crates/"{transport,rowbin}/src
cp scripts/desktop/{release.ts,publish.sh} "$MOCK/repo/scripts/desktop/"
cp package.json Cargo.{toml,lock} "$MOCK/repo/"
cp src-tauri/tauri.conf.json "$MOCK/repo/src-tauri/"
cp crates/rowbin/src/versions.rs "$MOCK/repo/crates/rowbin/src/"
cp crates/transport/src/lib.rs "$MOCK/repo/crates/transport/src/"
cd "$MOCK/repo"
bun scripts/desktop/release.ts version 0.8.0
git init --quiet -b main
git add .
git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgSign=false commit -qm release
git update-ref refs/remotes/origin/main HEAD
git tag v0.7.0
git tag "$TAG"
mkdir downloads
(
  cd downloads
  for name in arm64.{dmg,pkg} arm64-portable.zip source.tar.gz linux-x64.{deb,appimage} windows-x64.msi windows-x64-{setup.exe,portable.zip}; do
    echo "$name" > "rowbin-0.8.0-$name"
  done
  shasum -a 256 rowbin-0.8.0-{arm64.dmg,arm64.pkg,arm64-portable.zip,source.tar.gz} > macOS.sha256
  shasum -a 256 -b rowbin-*-linux-* > Linux.sha256
  shasum -a 256 -b rowbin-*-windows-* > Windows.sha256
)
cat > "$MOCK/gh" <<'STUB'
#!/bin/bash
set -eu
echo "$*" >> "$MOCK/log"
if [[ "$1" == api ]]; then
  echo v0.7.0
  if [[ -e "$MOCK/published" ]]; then echo "$TAG"; fi
  exit 0
fi
case "$2" in
  view)
    if [[ "$5" == isDraft,body ]]; then
      test -f "$MOCK/draft" || exit 1
      jq -n --arg body "<!-- rowbin-release $(git rev-parse HEAD) -->" '{isDraft:true,body:$body}'
    elif [[ "$5" == assets ]]; then
      cat "$MOCK/uploaded"
    else
      echo "Test release"
    fi ;;
  create) touch "$MOCK/draft";;
  upload)
    test -f "$MOCK/allow" || exit 2
    shift 3
    for file in "$@"; do
      if [[ "$file" != --clobber ]]; then shasum -a 256 "$file"; fi
    done | awk '{print "sha256:" $1 "\t" $2}' > "$MOCK/uploaded";;
  edit) touch "$MOCK/published";;
  *) exit 1;;
esac
STUB
chmod +x "$MOCK/gh"
export PATH="$MOCK:$PATH"
for name in arm64.dmg linux-x64.deb windows-x64.msi windows-x64-setup.exe; do
  file="downloads/rowbin-0.8.0-$name"
  mv "$file" "$MOCK/original"
  if bash scripts/desktop/publish.sh >"$MOCK/errors" 2>&1; then exit 1; fi
  echo broken > "$file"
  if bash scripts/desktop/publish.sh >"$MOCK/errors" 2>&1; then exit 1; fi
  test ! -f "$MOCK/draft"
  mv "$MOCK/original" "$file"
done
if bash scripts/desktop/publish.sh; then exit 1; fi
test -f "$MOCK/draft"
test ! -f "$MOCK/published"
touch "$MOCK/allow"
bash scripts/desktop/publish.sh
bash scripts/desktop/publish.sh
test "$(grep -c '^release edit ' "$MOCK/log")" = 1
test "$(grep -c '^release create ' "$MOCK/log")" = 1
grep -q -- '--generate-notes --notes-start-tag v0.7.0' "$MOCK/log"
test "$(wc -l < downloads/SHA256SUMS)" -eq 9
test "$(wc -l < "$MOCK/uploaded")" -eq 10
(cd downloads && shasum -a 256 -c SHA256SUMS)
echo "Checksum rejection, interrupted upload, draft recovery and publication retry passed."
