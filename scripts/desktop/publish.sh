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
# Only publish filenames verified against this version's platform manifests.
bun scripts/desktop/release.ts checksums
files=()
while read -r _ file; do files+=("$file"); done < downloads/SHA256SUMS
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
