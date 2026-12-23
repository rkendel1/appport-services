#!/usr/bin/env bash
# Packs the piece for npm, as @appport/piece-appport, into dist/ beside this script.
# Activepieces' own tools build it, in a checkout of the Activepieces it was tested with. That checkout is kept.
set -euo pipefail
command -v bun > /dev/null || exec npx --yes --package bun@1.4.4 -- bash "$0" "$@"

here="$(cd "$(dirname "$0")" && pwd)"
commit=b5bfac4c3dea053250f09696614a668ee337c475  # 0.96.0
checkout="${ACTIVEPIECES_CHECKOUT:-$here/.activepieces}"
piece="$checkout/packages/pieces/community/appport"

mkdir -p "$checkout" && cd "$checkout"
[ -d .git ] || git init --quiet
if [ "$(git rev-parse --quiet --verify HEAD || true)" != "$commit" ]; then
  git fetch --quiet --depth 1 https://github.com/activepieces/activepieces.git "$commit"
  git -c advice.detachedHead=false checkout --quiet FETCH_HEAD
fi

rm -rf "$piece" "$here/dist"
mkdir -p "$piece"
(cd "$here/../piece" && tar cf - --exclude node_modules --exclude dist .) | tar xf - -C "$piece"
node "$here/prepare.mjs" name "$piece"

bun install --filter @appport/piece-appport --filter @activepieces/cli --filter activepieces
npm run --silent cli -- pieces build appport
(cd "$piece" && npx vitest run)
node "$here/prepare.mjs" package "$piece" "$here/dist"
(cd "$here/dist" && npm pack --dry-run)
