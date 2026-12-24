#!/bin/sh
# fabPlane MCP one-line installer for macOS (Apple Silicon) and Linux (x64).
# Verifies SHA-256 against pinned release metadata, installs into
# ~/.local/share/fabplane/mcp/<version>, and installs ~/.local/bin/fabplane-mcp.
set -eu

RELEASE_VERSION="@RELEASE_VERSION@"
LINUX_X64_VERSION="@LINUX_X64_VERSION@"
LINUX_X64_URL="@LINUX_X64_URL@"
LINUX_X64_BYTES="@LINUX_X64_BYTES@"
LINUX_X64_SHA256="@LINUX_X64_SHA256@"
DARWIN_ARM64_VERSION="@DARWIN_ARM64_VERSION@"
DARWIN_ARM64_URL="@DARWIN_ARM64_URL@"
DARWIN_ARM64_BYTES="@DARWIN_ARM64_BYTES@"
DARWIN_ARM64_SHA256="@DARWIN_ARM64_SHA256@"

fail() {
  printf 'fabPlane MCP: %s\n' "$*" >&2
  exit 1
}

OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS:$ARCH" in
  Linux:x86_64|Linux:amd64)
    TARGET="linux-x64"
    ASSET_VERSION="$LINUX_X64_VERSION"
    ASSET_URL="$LINUX_X64_URL"
    ASSET_BYTES="$LINUX_X64_BYTES"
    ASSET_SHA256="$LINUX_X64_SHA256"
    ;;
  Darwin:arm64|Darwin:aarch64)
    TARGET="darwin-arm64"
    ASSET_VERSION="$DARWIN_ARM64_VERSION"
    ASSET_URL="$DARWIN_ARM64_URL"
    ASSET_BYTES="$DARWIN_ARM64_BYTES"
    ASSET_SHA256="$DARWIN_ARM64_SHA256"
    ;;
  *)
    fail "unsupported platform ($OS/$ARCH). Supported: Linux x64, macOS Apple Silicon (darwin-arm64)."
    ;;
esac

if [ -z "$ASSET_VERSION" ] || [ -z "$ASSET_URL" ] || [ -z "$ASSET_BYTES" ] || [ -z "$ASSET_SHA256" ]; then
  fail "release $RELEASE_VERSION does not include a kit for $TARGET."
fi

# 1. Fail fast: require Node.js >= 22
if ! command -v node >/dev/null 2>&1; then
  if [ "$OS" = "Darwin" ]; then
    fail "Node.js 22+ is required. Install it first: brew install node (or https://nodejs.org)"
  else
    fail "Node.js 22+ is required. Install it first: https://nodejs.org"
  fi
fi

NODE_VER="$(node -p 'process.versions.node' 2>/dev/null || true)"
NODE_MAJOR="${NODE_VER%%.*}"
case "$NODE_MAJOR" in
  ''|*[!0-9]*) NODE_MAJOR=0 ;;
esac
if [ "$NODE_MAJOR" -lt 22 ]; then
  if [ "$OS" = "Darwin" ]; then
    fail "Node.js 22+ is required (found v${NODE_VER:-unknown}). Upgrade with: brew install node (or https://nodejs.org)"
  else
    fail "Node.js 22+ is required (found v${NODE_VER:-unknown}). Upgrade at https://nodejs.org"
  fi
fi

# 2. Check required CLI tools
command -v curl >/dev/null 2>&1 || fail "curl is required."
command -v tar >/dev/null 2>&1 || fail "tar is required."
if command -v sha256sum >/dev/null 2>&1; then
  SHA_TOOL="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  SHA_TOOL="shasum"
else
  fail "sha256sum or shasum is required to verify the download."
fi

[ -n "${HOME:-}" ] || fail "HOME is not set."
CACHE_DIR="$HOME/.local/share/fabplane/mcp"
ROOT_DIR="$CACHE_DIR/$ASSET_VERSION"
RECEIPT_FILE="$ROOT_DIR/.archive-sha256"
STAGE_DIR=""
SHIM_TMP=""

cleanup() {
  if [ -n "$STAGE_DIR" ] && [ -d "$STAGE_DIR" ]; then
    rm -rf "$STAGE_DIR"
  fi
  if [ -n "$SHIM_TMP" ] && [ -f "$SHIM_TMP" ]; then
    rm -f "$SHIM_TMP"
  fi
}
trap cleanup EXIT INT TERM HUP

verify_install() {
  if [ ! -f "$RECEIPT_FILE" ]; then
    fail "missing checksum receipt at $RECEIPT_FILE"
  fi
  INSTALLED_SHA="$(cat "$RECEIPT_FILE")"
  if [ "$INSTALLED_SHA" != "$ASSET_SHA256" ]; then
    fail "different archive already installed at $ROOT_DIR"
  fi
  for rel in launch.mjs runtime.sha256 fabdesk-core engines/versions.json; do
    [ -e "$ROOT_DIR/$rel" ] || fail "incomplete installation: missing $ROOT_DIR/$rel"
  done
}

# 3. Download, verify SHA-256, and atomically stage if not already installed
if [ ! -d "$ROOT_DIR" ]; then
  if [ "${FABDESK_OFFLINE:-0}" = "1" ]; then
    fail "offline and missing $ROOT_DIR. Run the installer online first."
  fi

  mkdir -p "$CACHE_DIR"
  chmod 700 "$CACHE_DIR" 2>/dev/null || true

  # Check free disk space (~2 GiB + archive size)
  AVAIL_KB="$(df -Pk "$CACHE_DIR" | awk 'NR==2 {print $4}')"
  REQ_KB="$(( (ASSET_BYTES + 1023) / 1024 + 2097152 ))"
  case "$AVAIL_KB" in
    ''|*[!0-9]*) ;;
    *)
      if [ "$AVAIL_KB" -lt "$REQ_KB" ]; then
        REQ_MB="$(( (REQ_KB + 1023) / 1024 ))"
        AVAIL_MB="$(( AVAIL_KB / 1024 ))"
        fail "insufficient free disk space in $CACHE_DIR (need ~${REQ_MB} MiB, have ${AVAIL_MB} MiB)."
      fi
      ;;
  esac

  printf 'Installing fabPlane MCP %s (%s) into %s\n' "$ASSET_VERSION" "$TARGET" "$ROOT_DIR" >&2
  STAGE_DIR="$(mktemp -d "$ROOT_DIR.XXXXXX")"
  ARCHIVE="$STAGE_DIR/download.tgz"

  curl -fL --progress-bar "$ASSET_URL" -o "$ARCHIVE" || fail "download failed from $ASSET_URL"

  if [ "$SHA_TOOL" = "sha256sum" ]; then
    ACTUAL_SHA="$(sha256sum "$ARCHIVE" | awk '{print $1}')"
  else
    ACTUAL_SHA="$(shasum -a 256 "$ARCHIVE" | awk '{print $1}')"
  fi

  if [ "$ACTUAL_SHA" != "$ASSET_SHA256" ]; then
    fail "archive SHA-256 mismatch (expected $ASSET_SHA256, got $ACTUAL_SHA)."
  fi

  ACTUAL_BYTES="$(wc -c < "$ARCHIVE" | tr -d '[:space:]')"
  if [ "$ACTUAL_BYTES" != "$ASSET_BYTES" ]; then
    fail "archive size mismatch (expected $ASSET_BYTES bytes, got $ACTUAL_BYTES bytes)."
  fi

  tar -xzf "$ARCHIVE" --strip-components=1 -C "$STAGE_DIR"
  rm -f "$ARCHIVE"
  printf '%s' "$ASSET_SHA256" > "$STAGE_DIR/.archive-sha256"

  # mv nests the stage inside an existing directory. Rename exactly once instead.
  if ! node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$STAGE_DIR" "$ROOT_DIR" 2>/dev/null; then
    # A concurrent installer may have committed the same archive first.
    [ -d "$ROOT_DIR" ] || fail "failed to move staged install into $ROOT_DIR"
    rm -rf "$STAGE_DIR"
  fi
  STAGE_DIR=""
fi

verify_install

# 4. Install fabplane-mcp shim in ~/.local/bin
BIN_DIR="$HOME/.local/bin"
SHIM_PATH="$BIN_DIR/fabplane-mcp"
mkdir -p "$BIN_DIR"
SHIM_TMP="$(mktemp "$BIN_DIR/.fabplane-mcp.XXXXXX")"
cat > "$SHIM_TMP" <<EOF
#!/bin/sh
exec node "\$HOME/.local/share/fabplane/mcp/$ASSET_VERSION/launch.mjs" "\$@"
EOF
chmod 755 "$SHIM_TMP"
mv -f "$SHIM_TMP" "$SHIM_PATH"
SHIM_TMP=""

IN_PATH=0
case ":${PATH:-}:" in
  *":$BIN_DIR:"*) IN_PATH=1 ;;
esac

# 5. Post-install check
if [ "${FABPLANE_MCP_SKIP_DOCTOR:-0}" != "1" ]; then
  if ! "$SHIM_PATH" doctor; then
    if [ "$OS" = "Linux" ]; then
      printf '\nfabPlane MCP: doctor check failed.\n' >&2
      printf 'On Debian/Ubuntu, install the required system libraries and re-run doctor:\n' >&2
      printf '  sudo apt install libwebkit2gtk-4.1-0 libopengl0 libgl1 libsecret-1-0 fonts-dejavu-core\n' >&2
    else
      printf '\nfabPlane MCP: doctor check failed. Fix the reported issue and re-run doctor.\n' >&2
    fi
    exit 1
  fi
fi

# 6. Next-step banner
printf '\nfabPlane MCP %s installed.\n' "$ASSET_VERSION"
if [ "$IN_PATH" -eq 0 ]; then
  if [ "$OS" = "Darwin" ]; then
    SHELL_RC="~/.zshrc"
  else
    SHELL_RC="~/.bashrc"
  fi
  printf '\nAdd ~/.local/bin to your PATH (and %s for future shells):\n' "$SHELL_RC"
  printf '  export PATH="$HOME/.local/bin:$PATH"\n'
  printf 'Or run directly right now:\n'
  printf '  %s --help\n' "$SHIM_PATH"
fi
printf '\nNext steps:\n'
printf '  1. fabplane-mcp init ./my-board\n'
printf '  2. cd ./my-board && claude   # or: codex\n'
printf '  3. Ask your agent to run fabplane_status\n'
