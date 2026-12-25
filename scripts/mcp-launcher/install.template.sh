#!/bin/sh
# Generated from this release's verified Desktop manifest.
set -eu
fail() { echo "fabPlane: $*" >&2; exit 1; }
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) os=linux; url='@linux_url@'; sha='@linux_sha@'; command -v dpkg-deb >/dev/null || fail 'Install dpkg-deb first.' ;;
  Darwin:arm64) os=mac; url='@mac_url@'; sha='@mac_sha@' ;;
  *) fail 'Requires Linux x64 or Apple Silicon macOS.' ;;
esac
[ -n "$url" ] || fail 'This artifact is for a different platform.'
base="$HOME/.local/share/fabplane/builds"
dest="$base/@tag@"
bin="$HOME/.local/bin"
mkdir -p "$base" "$bin"
mkdir "$base/.install-lock" 2>/dev/null || fail "Another installation is in progress ($base/.install-lock)."
tmp=
trap 'if [ -n "$tmp" ]; then rm -rf "$tmp"; fi; rmdir "$base/.install-lock"' EXIT
trap 'exit 1' INT TERM HUP
tmp=$(mktemp -d "$base/.stage.XXXXXXXX")
headless=${FABPLANE_NO_DESKTOP_APP:-0}
if [ "$os" = mac ]; then
  app=fabPlane.app
  resources="$app/Contents/Resources"
  link="$HOME/Applications/fabPlane.app"
else
  app=fabplane
  resources="$app/resources"
  link="$bin/fabplane"
fi
if [ "$headless" != 1 ]; then
  if [ -L "$link" ]; then
    case "$(readlink "$link")" in "$base"/*) ;; *) fail "Unmanaged link: $link" ;; esac
  elif [ -e "$link" ]; then fail "Already exists: $link"; fi
fi
[ ! -L "$dest" ] || fail "Unexpected build link: $dest"
if [ ! -d "$dest" ]; then
  case "$url" in
    https://*) archive="$tmp/download"; curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "$url" -o "$archive" ;;
    *) archive="$(dirname "$0")/$url" ;;
  esac
  if [ "$os" = mac ]; then actual=$(shasum -a 256 "$archive"); else actual=$(sha256sum "$archive"); fi
  [ "${actual%% *}" = "$sha" ] || fail 'Desktop download checksum mismatch.'
  mkdir "$tmp/build"
  if [ "$os" = mac ]; then
    ditto -x -k "$archive" "$tmp/unpack"
    src="$tmp/unpack/$app"
  else
    dpkg-deb -x "$archive" "$tmp/unpack"
    set -- "$tmp/unpack"/opt/*/resources/core/fabdesk-core
    [ "$#" = 1 ] && [ -x "$1" ] || fail 'Unexpected Desktop layout.'
    res=${1%/core/fabdesk-core}
    src=${res%/resources}
  fi
  # Keep the signed app intact. Headless installs only skip the GUI link.
  mv "$src" "$tmp/build/$app"
  "$tmp/build/$resources/core/fabdesk-core" mcp-cli doctor
  printf '%s\n' "$sha" > "$tmp/build/.sha256"
  mv "$tmp/build" "$dest"
else
  [ "$(cat "$dest/.sha256")" = "$sha" ] || fail "Unexpected existing build: $dest"
  "$dest/$resources/core/fabdesk-core" mcp-cli doctor
fi
"$dest/$resources/core/fabdesk-core" install-mcp
if [ "$headless" != 1 ]; then
  if [ "$os" = mac ]; then
    mkdir -p "$HOME/Applications"
    ln -sfn "$dest/$app" "$link"
  else
    ln -sfn "$dest/$app/fabplane" "$link"
  fi
fi
echo 'Installed fabPlane @tag@. Add ~/.local/bin to PATH and run fabplane-mcp --help.'
