#!/bin/bash
# Run on the tagged commit, after all platform jobs have succeeded.
set -euo pipefail
: "${GH_REPO:?}" "${TAG:?}"
bun scripts/desktop/release.ts check "$TAG"
test "$(git rev-parse HEAD)" = "$(git rev-parse "refs/tags/$TAG^{commit}")"
git merge-base --is-ancestor HEAD origin/main
gh api --paginate "repos/$GH_REPO/releases?per_page=100" --jq '.[] | select(.draft == false) | .tag_name' > published-tags.txt
if grep -Fqx "$TAG" published-tags.txt; then
  echo "$TAG is already published. Leaving it unchanged."
  exit 0
fi
bun scripts/desktop/release.ts meta "$TAG" > release-meta
previous=$(sed -n 's/^previous=//p' release-meta)
latest=$(sed -n 's/^latest=//p' release-meta)
version=${TAG#v}
mac=("Rowbin-$version-arm64.pkg" "Rowbin-$version-arm64-portable.zip" "Rowbin-$version-source.tar.gz")
linux=("Rowbin-$version-linux-x64.AppImage" "Rowbin-$version-linux-x64.deb")
windows=("Rowbin-$version-windows-x64-portable.zip" "Rowbin-$version-windows-x64-setup.exe")
files=("${mac[@]}" "${linux[@]}" "${windows[@]}")
(
  cd downloads
  # A missing, mismatched or stale package must fail before creating a draft.
  shasum -a 256 "${mac[@]}" | cmp - macOS.sha256
  shasum -a 256 -b "${linux[@]}" | LC_ALL=C sort | diff -u <(LC_ALL=C sort Linux.sha256) -
  shasum -a 256 -b "${windows[@]}" | LC_ALL=C sort | diff -u <(LC_ALL=C sort Windows.sha256) -
  shasum -a 256 "${files[@]}" > SHA256SUMS
)
marker="<!-- rowbin-release $(git rev-parse HEAD) -->"
if draft=$(gh release view "$TAG" --json isDraft,body); then
  # Only resume an unfinished draft made by this workflow for this exact revision.
  jq -e --arg marker "$marker" '.isDraft and (.body | contains($marker))' <<< "$draft" >/dev/null
else
  args=(--draft --verify-tag --title "$TAG" --notes "$(cat notes.md)

$marker")
  if [[ -n "$previous" ]]; then args+=(--generate-notes --notes-start-tag "$previous"); fi
  if grep -qx 'prerelease=true' release-meta; then args+=(--prerelease); fi
  gh release create "$TAG" "${args[@]}"
fi
files+=(SHA256SUMS)
(cd downloads && gh release upload "$TAG" "${files[@]}" --clobber)
# Check the exact bytes GitHub stored before publishing.
gh release view "$TAG" --json assets --jq '.assets[] | [.digest,.name] | @tsv' | LC_ALL=C sort > stored
(cd downloads && shasum -a 256 "${files[@]}") | awk '{print "sha256:" $1 "\t" $2}' | LC_ALL=C sort | diff -u stored -
gh release edit "$TAG" --draft=false --latest="$latest"
gh release view "$TAG" --json url --jq .url | tee -a "$GITHUB_STEP_SUMMARY"
