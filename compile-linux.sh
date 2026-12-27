#!/bin/sh
set -eu
cd "$(dirname "$0")"
compiler="$PWD"/compiler/node_modules/@oven/bun-linux-x64/bin/bun
target=${1-linux-x64}
output=${2-dist/lohihana}
case "$target" in
  linux-x64) runtime=$compiler ;;
  linux-arm64|darwin-arm64) runtime="$PWD"/compiler/targets/node_modules/@oven/bun-${target%-*}-aarch64/bin/bun ;;
  darwin-x64) runtime="$PWD"/compiler/targets/node_modules/@oven/bun-darwin-x64/bin/bun ;;
  windows-x64) runtime="$PWD"/compiler/targets/node_modules/@oven/bun-windows-x64/bin/bun.exe ;;
  *) exit 1 ;;
esac
# Pass a lockfile-pinned local runtime so Bun never fetches a target by name.
test -f "$runtime"
cd "${3-.}"
# Pass one JSON string literal. The compiler embeds these exact texts.
licenses=$(node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1).map(name => require("node:fs").readFileSync(name, "utf8")).join("\n")))' \
  LICENSE NOTICE THIRD_PARTY_LICENSES.md)
exec /usr/bin/env -i "$compiler" build --compile --reject-unresolved \
  --target="bun-$target" --compile-executable-path="$runtime" \
  --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  --no-compile-autoload-tsconfig --no-compile-autoload-package-json \
  --define LOHIHANA_STANDALONE=true --define "LOHIHANA_LICENSES=$licenses" --outfile "$output" lohihana.mjs
