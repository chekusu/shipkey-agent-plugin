#!/bin/sh
# The tests run the plugin against shipkey's own issuer and gateway code. This fetches that code into vendor/shipkey.
set -eu
cd "$(dirname "$0")/.."
if [ -d vendor/shipkey/.git ]; then
  git -C vendor/shipkey pull --ff-only --depth 1
else
  mkdir -p vendor
  git clone --depth 1 https://github.com/chekusu/shipkey vendor/shipkey
fi
cd vendor/shipkey
bun install --frozen-lockfile
(cd packages/core && bun run build)
