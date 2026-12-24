#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

# The standalone Command Line Tools contain everything needed for this helper.
if [ -z "${DEVELOPER_DIR:-}" ] && [ -x /Library/Developer/CommandLineTools/usr/bin/clang ]; then
  export DEVELOPER_DIR=/Library/Developer/CommandLineTools
fi

out=assets/read-selection
if [ "${1:-}" != "--test" ] && [ -x "$out" ] && [ "$out" -nt native/read-selection.m ] && [ "$out" -nt native/build.sh ]; then
  exit 0
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
compile() {
  xcrun --sdk macosx clang -fobjc-arc -Os -Wall -Wextra -mmacosx-version-min=12.0 \
    -framework AppKit -framework ApplicationServices "$@"
}

if [ "${1:-}" = "--test" ]; then
  compile tests/selection-native.m -o "$tmp/test-selection"
  "$tmp/test-selection"
  exit 0
fi

compile -arch arm64 -arch x86_64 native/read-selection.m -o "$tmp/read-selection"
mv "$tmp/read-selection" "$out"
