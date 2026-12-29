#!/bin/sh

set -eu

npm run test

# Provider packages version independently of the chain below. Each installs from its own lockfile and must pass
# before anything is published. packages/identity-providers versions independently too.
# physical needs the mosquitto broker (apt-get install mosquitto) for its tests.
# imessage is tested against a stand-in for Apple, not Apple.
# feltdb is not in this loop: its own suite imports @appport/testing/durable-state (1.8, not on npm), so it cannot
# `npm ci && npm test`. It is gated by the root suite instead (tests/durable-state-host.test.ts runs it end to end),
# and is built from src/ alone when packed (tsconfig.build.json). Move it into the loop when 1.8 is published.
providers="stripe google-calendar microsoft-calendar slack prodigi physical imessage"
for provider in $providers; do
  (cd "providers/$provider" && npm ci && npm test)
done
(cd packages/identity-providers && npm ci && npm test)

# The Activepieces piece is built inside a checkout of Activepieces, so only when its version is new.
piece="integrations/activepieces/npm"
piece_version="$(node -p "require('./integrations/activepieces/piece/package.json').version")"
if npm view "@appport/piece-appport@$piece_version" version >/dev/null 2>&1; then
  printf '@appport/piece-appport@%s is already published; skipping.\n' "$piece_version"
  piece=""
else
  "$piece/pack.sh"
fi

# @appport/runtime and create-appport must accept the versions published with them.
node scripts/release-versions.mjs check

# Publish order is protocol -> services -> consumers. This package declares the
# @appport/protocol range it needs; refuse to publish unless a published version
# satisfies it, so a consumer never installs a services release that depends on a
# protocol version that does not exist on npm.
protocol_range="$(node -p "require('./package.json').dependencies['@appport/protocol']")"
if ! npm view "@appport/protocol@$protocol_range" version >/dev/null 2>&1; then
  printf 'No published @appport/protocol satisfies %s. Publish the protocol first.\n' "$protocol_range" >&2
  exit 1
fi

publish_args="--access public"

if [ -f .env.local ]; then
  set -a
  . ./.env.local
  set +a
fi

if [ -n "${NPM_OTP:-}" ]; then
  publish_args="$publish_args --otp=$NPM_OTP"
fi

publish_package() {
  package_dir="$1"
  package_name="$(node -p "require('$package_dir/package.json').name")"
  package_version="$(node -p "require('$package_dir/package.json').version")"

  if npm view "$package_name@$package_version" version >/dev/null 2>&1; then
    printf '%s@%s is already published; skipping.\n' "$package_name" "$package_version"
    return
  fi

  npm publish "$package_dir" $publish_args
}

if [ -n "${NPM_TOKEN:-}" ]; then
  npm_userconfig="$(mktemp "${TMPDIR:-/tmp}/appport-npmrc.XXXXXX")"
  trap 'rm -f "$npm_userconfig"' EXIT HUP INT TERM
  chmod 600 "$npm_userconfig"
  printf '//registry.npmjs.org/:_authToken=%s\n' "$NPM_TOKEN" > "$npm_userconfig"
  export NPM_CONFIG_USERCONFIG="$npm_userconfig"
fi

publish_package .
publish_package ./packages/runtime
publish_package ./packages/create-appport
publish_package ./packages/identity-providers
for provider in $providers; do
  publish_package "./providers/$provider"
done
publish_package ./providers/feltdb
if [ -n "$piece" ]; then
  publish_package "./$piece/dist"
fi
# Last: it installs the piece and the packages above from npm when it starts.
publish_package ./integrations/activepieces/demo
