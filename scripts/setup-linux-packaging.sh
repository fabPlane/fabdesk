#!/usr/bin/env bash
# Download distro-authenticated packaging/test tools into job temp; no root or system writes.
set -euo pipefail
packages=()
command -v ar >/dev/null || packages+=(binutils binutils-x86-64-linux-gnu)
# atlc's pinned source and its installer tests use tar.bz2 archives.
command -v bzip2 >/dev/null || packages+=(bzip2)
if [ "${#packages[@]}" -eq 0 ]; then
  exit 0
fi
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_PATH:?GITHUB_PATH is required}"
tools=$(mktemp -d "$RUNNER_TEMP/debian-packaging.XXXXXX")
mkdir -p "$tools/state/lists/partial" "$tools/cache/archives/partial" "$tools/root" "$tools/bin"
apt_options=(
  -o "Dir::State=$tools/state"
  -o "Dir::State::status=/var/lib/dpkg/status"
  -o "Dir::Cache=$tools/cache"
  -o "Debug::NoLocking=1"
  -o "APT::Sandbox::User=$(id -un)"
)
# Both tools are in Ubuntu's `main`. Reading only its package list is about 9 MB
# instead of 55 MB, most of which is `universe`. Same mirrors, signatures and keys.
ubuntu_sources=/etc/apt/sources.list.d/ubuntu.sources
if [ -f "$ubuntu_sources" ] && grep -Eq '^Components:.*\bmain\b' "$ubuntu_sources"; then
  mkdir -p "$tools/sources"
  sed -E 's/^Components:.*/Components: main/' "$ubuntu_sources" > "$tools/sources/ubuntu.sources"
  apt_options+=(
    -o "Dir::Etc::sourcelist=/dev/null"
    -o "Dir::Etc::sourceparts=$tools/sources"
    -o "Acquire::Languages=none"
  )
fi
# During mirror publication a signed Release file can briefly refer to a
# different index size. Refresh metadata again, never trust a partial update.
for delay in 10 30 0; do
  if apt-get "${apt_options[@]}" -o APT::Update::Error-Mode=any update -qq; then
    break
  else
    status=$?
    if (( delay == 0 )); then exit "$status"; fi
    echo "Package index update failed. Retrying in ${delay}s." >&2
    sleep "$delay"
  fi
done
# Reinstall also handles a package recorded as installed while its executable is
# absent from this job's PATH (minimal runner images and isolated tool paths).
apt-get "${apt_options[@]}" install -y -qq --reinstall --download-only --no-install-recommends "${packages[@]}"
for package in "$tools/cache/archives/"*.deb; do
  dpkg-deb -x "$package" "$tools/root"
done
# Scope these libraries to ar; do not override loaders for KiCad or other build tools.
if [ -x "$tools/root/usr/bin/x86_64-linux-gnu-ar" ]; then
cat > "$tools/bin/ar" <<WRAPPER
#!/usr/bin/env bash
set -euo pipefail
export LD_LIBRARY_PATH="$tools/root/usr/lib/x86_64-linux-gnu\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}"
exec "$tools/root/usr/bin/x86_64-linux-gnu-ar" "\$@"
WRAPPER
chmod +x "$tools/bin/ar"
"$tools/bin/ar" --version
fi
if [ -x "$tools/root/bin/bzip2" ]; then
  ln -s "$tools/root/bin/bzip2" "$tools/bin/bzip2"
elif [ -x "$tools/root/usr/bin/bzip2" ]; then
  ln -s "$tools/root/usr/bin/bzip2" "$tools/bin/bzip2"
fi
echo "$tools/bin" >> "$GITHUB_PATH"
