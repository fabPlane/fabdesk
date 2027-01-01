#!/bin/sh
# Builds the prototype with its KiCad editor as one Blood workspace. The editor stays its own package in
# ../blood-kicad; this copies it and the SDK packages beside `src`, into ignored folders.
set -eu
cd "$(dirname "$0")"
kicad=../blood-kicad
[ -d "$kicad/native/src/gen" ] && [ -d "$kicad/native/pkg" ] || { echo "Run ../blood-kicad/build.sh gen first" >&2; exit 1; }
release=$(cd "${FABKICAD_BLOOD_RELEASE_DIR:?Point to the official Blood 0.0.29 release directory}" && pwd)
"$release/blood" --version | grep -q '^blood 0\.0\.29 '
export BLOOD_STD_STORE="$release/std-store"
mkdir -p native/.local
rsync -a --delete "$kicad/native/pkg/" native/pkg/
rsync -a --delete "$kicad/native/src/" native/kicad/
cd native
case "${1:-build}" in
  test) "$release/blood" test fabchat ;;
  build) "$release/blood" build fabchat.main --release -o .local/fabchat ;;
  check) "$release/blood" build fabchat.appcheck.main --release -o .local/fabchat-check ;;
  bench) "$release/blood" build fabchat.bench.main --release -o .local/fabchat-bench ;;
  *) echo "Usage: $0 test|build|check|bench" >&2; exit 2 ;;
esac
