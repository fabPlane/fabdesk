#!/bin/sh
# Reproducible native experiment, without changing global Blood or KiCad installations.
set -eu
cd "$(dirname "$0")"
: "${FABKICAD_BLOOD_RELEASE_DIR:?Point to the official Blood 0.0.29 release directory}"
: "${FABKICAD_BLOOD_SDK_DIR:?Point to the official Blood 0.0.29 source checkout}"
release=$(cd "$FABKICAD_BLOOD_RELEASE_DIR" && pwd)
sdk=$(cd "$FABKICAD_BLOOD_SDK_DIR" && pwd)
pin=e81cbcb1b714fe58b5f7105029795fb684385674
"$release/blood" --version | grep -q '^blood 0\.0\.29 '
[ "$(git -C "$sdk" rev-parse HEAD)" = "$pin" ] || { echo "Expected exactly Blood SDK $pin" >&2; exit 1; }
[ -z "$(git -C "$sdk" status --porcelain --untracked-files=no)" ] || { echo "SDK tracked sources have local changes" >&2; exit 1; }
export BLOOD_STD_STORE="$release/std-store"
mkdir -p native/.local native/apps
if [ ! -d native/pkg ]; then
  cp -R "$sdk/pkg" native/pkg
  cp -R "$sdk/apps/bproto" native/apps/bproto
  printf '%s\n' "$pin" > native/.local/sdk-commit
fi
[ -f native/.local/sdk-commit ] && [ "$(cat native/.local/sdk-commit)" = "$pin" ] || { echo "SDK copy is stale; move native/pkg and native/apps aside and retry" >&2; exit 1; }
case "${1:-build}" in
  gen)
    (cd native && "$release/blood" build bproto.main --release -o .local/bproto)
    bun gen.ts --kicad "${FABKICAD_KICAD_DIR:-/Applications/fabPlane.app/Contents/Resources/pcb/kicad}" --bproto native/.local/bproto
    ;;
  test) (cd native && "$release/blood" test fabkicad) ;;
  build)
    (cd native
      "$release/blood" build fabkicad.main --release -o .local/fabkicad
      "$release/blood" build fabkicad.schwindow.main --release -o .local/fabkicad-schematic
      "$release/blood" build fabkicad.render3d.main --release -o .local/fabkicad-3d
      "$release/blood" build fabkicad.sch.main --release -o .local/fabkicad-sch-check
      "$release/blood" build fabkicad.check.main --release -o .local/fabkicad-check
      "$release/blood" build fabkicad.pcbcheck.main --release -o .local/fabkicad-pcb-check
      "$release/blood" build fabkicad.bench.main --release -o .local/fabkicad-bench
      "$release/blood" build fabkicad.renderbench.main --release -o .local/fabkicad-render-bench
    ) ;;
  *) echo "Usage: $0 gen|test|build" >&2; exit 2 ;;
esac
