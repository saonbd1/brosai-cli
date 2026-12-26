#!/usr/bin/env bash
# Cut a release: builds binaries, zips source, creates GitHub release.
# Usage: ./release.sh 0.6.0   (run from repo root; requires bun + gh)
set -euo pipefail

VER="${1:?usage: ./release.sh <version>}"
VER="${VER#v}"   # accept "0.6.32" or "v0.6.32" — the tag always gets exactly one v
[[ "$VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$ ]] || { echo "bad version: $VER (expected e.g. 0.6.32)"; exit 1; }
TAG="v$VER"
REPLACE_EXISTING_RELEASE="${BROSAI_REPLACE_EXISTING_RELEASE:-0}"
command -v bun >/dev/null || { echo "bun required"; echo "  curl -fsSL https://bun.sh/install | bash"; exit 1; }
command -v gh  >/dev/null || { echo "gh required (github cli, authenticated)"; exit 1; }

cd "$(dirname "$0")"

if [[ "$REPLACE_EXISTING_RELEASE" == "1" ]]; then
  gh release view "$TAG" --json tagName >/dev/null || { echo "cannot replace $TAG: existing GitHub release was not found"; exit 1; }
  git tag -d "$TAG" >/dev/null 2>&1 || true
fi

echo "==> checking embedded modules"
node tools/check-embeds.mjs || { echo "embedded module check failed — fix before releasing"; exit 1; }

echo "==> bumping VERSION to $VER"
sed -i "s/^export const VERSION = \".*\";/export const VERSION = \"$VER\";/" src/update.ts
grep -q "VERSION = \"$VER\"" src/update.ts || { echo "failed to bump VERSION"; exit 1; }

echo "==> building binaries"
bun build src/cli.ts --compile --target=bun-linux-x64 --outfile brosai-linux
bun build src/cli.ts --compile --target=bun-windows-x64 --outfile brosai.exe

echo "==> committing version bump"
git add src/update.ts
if ! git diff --cached --quiet; then
  git commit -m "release: v$VER" -m "Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>"
  git push origin HEAD
fi

echo "==> updating CHANGELOG.md"
PREV=$(git tag --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$' | head -1 || true)
RANGE="${PREV:+$PREV..}HEAD"
mapfile -t SUBJECTS < <(git log --no-merges --pretty=%s "$RANGE" | grep -vE '^(release:|docs: changelog)' || true)

shopt -s nocasematch
ADD=""; FIX=""; SEC=""; CHG=""
for s in "${SUBJECTS[@]:-}"; do
  [ -z "$s" ] && continue
  if [[ "$s" =~ security|vulnerab|cve ]]; then SEC+="- $s"$'\n'
  elif [[ "$s" =~ ^(add|adds|added|new|feat|implement|introduce|support|create|ship|launch)([[:space:]:,-]|$) ]]; then ADD+="- $s"$'\n'
  elif [[ "$s" =~ ^(fix|fixes|fixed|bug|correct|repair|resolve|patch|prevent)([[:space:]:,-]|$) ]]; then FIX+="- $s"$'\n'
  else CHG+="- $s"$'\n'; fi
done
shopt -u nocasematch
[ -z "$ADD$FIX$SEC$CHG" ] && CHG="- Maintenance release"$'\n'

{
  echo "## [$TAG] — $(date +%F)"; echo
  [ -n "$ADD" ] && { echo "### Added"; echo; printf '%s' "$ADD"; echo; }
  [ -n "$FIX" ] && { echo "### Fixed"; echo; printf '%s' "$FIX"; echo; }
  [ -n "$SEC" ] && { echo "### Security"; echo; printf '%s' "$SEC"; echo; }
  [ -n "$CHG" ] && { echo "### Changed"; echo; printf '%s' "$CHG"; echo; }
} > /tmp/cl-section.md

FIRST=$(grep -n '^## \[' CHANGELOG.md | head -1 | cut -d: -f1 || true)
if [ -n "$FIRST" ]; then
  { head -n $((FIRST-1)) CHANGELOG.md; cat /tmp/cl-section.md; echo; tail -n +"$FIRST" CHANGELOG.md; } > /tmp/cl-new.md
else
  cp CHANGELOG.md /tmp/cl-new.md && cat /tmp/cl-section.md >> /tmp/cl-new.md
fi
mv /tmp/cl-new.md CHANGELOG.md
git add CHANGELOG.md
git commit -m "docs: changelog for $TAG" -m "Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>" && git push origin HEAD

echo "==> zipping source"
git archive --format=zip --prefix="brosai-cli-$VER/" HEAD -o "/tmp/brosai-src-$VER.zip"

echo "==> generating checksums"
node -e 'const {createHash}=require("node:crypto");const {readFileSync}=require("node:fs");const {basename}=require("node:path");for(const file of process.argv.slice(1))console.log(createHash("sha256").update(readFileSync(file)).digest("hex")+"  "+basename(file));' \
  brosai-linux brosai.exe "/tmp/brosai-src-$VER.zip" > /tmp/SHA256SUMS

echo "==> tagging $TAG"
if [[ "$REPLACE_EXISTING_RELEASE" == "1" ]]; then
  git tag -fa "$TAG" -m "Release $TAG"
  git push --force origin "$TAG"
else
  git tag -a "$TAG" -m "Release $TAG" || true
  git push origin "$TAG"
fi

echo "==> creating release"
if [[ "$REPLACE_EXISTING_RELEASE" == "1" ]]; then
  gh release upload "$TAG" \
    brosai-linux brosai.exe "/tmp/brosai-src-$VER.zip#brosai-src-$VER.zip" /tmp/SHA256SUMS \
    --clobber
  gh release edit "$TAG" --title "$TAG" --notes-file /tmp/cl-section.md
else
  gh release create "$TAG" \
    brosai-linux brosai.exe "/tmp/brosai-src-$VER.zip#brosai-src-$VER.zip" /tmp/SHA256SUMS \
    --title "$TAG" --generate-notes
fi

echo "done: https://github.com/saonbd1/brosai-cli/releases/tag/$TAG"
