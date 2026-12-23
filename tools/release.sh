#!/usr/bin/env bash
# Intentionally separate from build: run only when publishing is authorized.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $# != 2 || $1 != --publish ]]; then
  echo 'Usage: bash tools/release.sh --publish X.Y.Z' >&2
  exit 2
fi
version=$2
if [[ -n $(git status --porcelain) ]]; then
  echo 'Release from a clean, committed checkout.' >&2
  exit 1
fi
if [[ $(git branch --show-current) == main ]]; then
  echo 'Release from a staging branch or detached commit before advancing main.' >&2
  exit 1
fi
python3 tools/build.py --version "$version"
# Compare numeric components of all remote version tags, including prereleases.
gh api --paginate --slurp repos/tcabanski/pf2e-spell-highlighter/tags | python3 -c '
import json, re, sys
requested = tuple(map(int, sys.argv[1].split(".")))
pages = json.load(sys.stdin)
if not isinstance(pages, list) or not pages or not all(isinstance(page, list) for page in pages):
    sys.exit("Invalid tag listing.")
versions = [tuple(map(int, match.groups())) for page in pages for tag in page
            if (match := re.fullmatch(r"v(\d+)\.(\d+)\.(\d+)(?:[-+].+)?", tag["name"]))]
if versions and requested <= max(versions):
    sys.exit("Release version must exceed v" + ".".join(map(str, max(versions))))
' "$version"
commit=$(git rev-parse HEAD)
# The commit must already exist on GitHub. Creating the ref fails if the tag
# exists, rather than accidentally publishing assets for a different commit.
gh api repos/tcabanski/pf2e-spell-highlighter/git/refs -f ref="refs/tags/v$version" -f sha="$commit" >/dev/null
# release create uploads assets to a draft before publishing the prerelease.
gh release create "v$version" dist/module.zip dist/module.json \
  --repo tcabanski/pf2e-spell-highlighter --verify-tag --prerelease \
  --title "PF2e Spell Highlighter v$version" \
  --notes 'Public test release. See README for setup, privacy, and limitations.'
gh release view "v$version" --repo tcabanski/pf2e-spell-highlighter --json tagName,isPrerelease,assets,url
