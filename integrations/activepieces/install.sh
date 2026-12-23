#!/usr/bin/env bash
# Puts the piece into a checkout of Activepieces, whose dependencies are installed, and builds it.
set -euo pipefail
from="$(cd "$(dirname "$0")/piece" && pwd)"
activepieces="$(cd "${1:?Usage: install.sh <activepieces checkout>}" && pwd)"
to="$activepieces/packages/pieces/community/appport"
[ -f "$activepieces/tsconfig.base.json" ] || { echo "$activepieces is not a checkout of Activepieces" >&2; exit 1; }

rm -rf "$to/src" "$to/test"
mkdir -p "$to"
(cd "$from" && tar cf - --exclude node_modules --exclude dist .) | tar xf - -C "$to"

# Alphabetical order, one entry, everything else in the file untouched.
node - "$activepieces/tsconfig.base.json" <<'NODE'
const { readFileSync, writeFileSync } = require('node:fs');
const file = process.argv[2], text = readFileSync(file, 'utf8');
if (!text.includes('"@activepieces/piece-appport"')) {
  const entries = [...text.matchAll(/^ {6}"(@activepieces\/piece-[^"]+)": \[/gm)];
  const next = entries.find((entry) => entry[1] > '@activepieces/piece-appport') ?? entries.at(-1);
  writeFileSync(file, `${text.slice(0, next.index)}      "@activepieces/piece-appport": [\n        "packages/pieces/community/appport/src/index.ts"\n      ],\n${text.slice(next.index)}`);
}
NODE

cd "$activepieces"
bun install
npx turbo run build --filter=@activepieces/piece-appport  # The piece, after the packages of the workspace it needs
echo "Built $to"
