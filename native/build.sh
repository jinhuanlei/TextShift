#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

# The standalone Command Line Tools contain everything needed for this helper.
if [ -z "${DEVELOPER_DIR:-}" ] && [ -x /Library/Developer/CommandLineTools/usr/bin/clang ]; then
  export DEVELOPER_DIR=/Library/Developer/CommandLineTools
fi

out=assets/read-selection
if [ -x "$out" ] && [ "$out" -nt native/read-selection.m ] && [ "$out" -nt native/build.sh ]; then
  exit 0
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
xcrun --sdk macosx clang -fobjc-arc -Os -Wall -Wextra -arch arm64 -arch x86_64 \
  -mmacosx-version-min=12.0 -framework AppKit -framework ApplicationServices \
  native/read-selection.m -o "$tmp/read-selection"
mv "$tmp/read-selection" "$out"
