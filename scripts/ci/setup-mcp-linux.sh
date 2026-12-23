#!/usr/bin/env bash
# The NAS image has no desktop stack. Use its signed distro packages without
# sudo, modifying the host, or copying host libraries into the release kit.
set -euo pipefail
cli=dist/pcb/linux-x64/kicad/kicad-cli
if "$cli" api-server --help >/dev/null 2>&1; then exit 0; fi
root=$(mktemp -d "$RUNNER_TEMP/mcp-libs.XXXXXX")
mkdir -p "$root/lists/partial" "$root/archives/partial"
# APT takes its frontend lock next to the dpkg status file even for downloads.
cp /var/lib/dpkg/status "$root/status"
apt=(apt-get -o "Dir::State::status=$root/status" -o "Dir::State::lists=$root/lists" -o "Dir::Cache=$root"
  -o Acquire::Retries=3 -o Acquire::Languages=none)
"${apt[@]}" update -qq
"${apt[@]}" install -y --download-only --no-install-recommends \
  libwebkit2gtk-4.1-0 fonts-dejavu-core libsecret-1-0 libgl1 libopengl0 libegl1 libatomic1
for deb in "$root"/archives/*.deb; do
  dpkg-deb -x "$deb" "$root/runtime"
done
export LD_LIBRARY_PATH="$root/runtime/usr/lib/x86_64-linux-gnu:$root/runtime/lib/x86_64-linux-gnu"
export FONTCONFIG_FILE="$root/fonts.conf"
cat > "$FONTCONFIG_FILE" <<EOF
<fontconfig><dir>$root/runtime/usr/share/fonts</dir><dir>/usr/share/fonts</dir><cachedir>$root/font-cache</cachedir></fontconfig>
EOF
echo "FONTCONFIG_FILE=$FONTCONFIG_FILE" >> "$GITHUB_ENV"
"$cli" api-server --help >/dev/null
echo "LD_LIBRARY_PATH=$LD_LIBRARY_PATH" >> "$GITHUB_ENV"
echo "MCP_TEST_LIBRARY_PATH=$LD_LIBRARY_PATH" >> "$GITHUB_ENV"
echo "MCP_TEST_FONTCONFIG_FILE=$FONTCONFIG_FILE" >> "$GITHUB_ENV"
