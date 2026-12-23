#!/usr/bin/env bash
# The ephemeral NAS image lacks a compiler. Extract only
# verified native tools into job storage, without running package installers.
set -euo pipefail
tools=$(mktemp -d "$RUNNER_TEMP/cmake-tools.XXXXXX")
wheel() {
  local archive="$tools/$1.whl"
  curl -fsSL --retry 3 "https://files.pythonhosted.org/packages/py3/${1:0:1}/$1/$2.whl" -o "$archive"
  echo "$3  $archive" | sha256sum -c -
  unzip -q "$archive" -d "$tools"
}
wheel cmake cmake-3.31.6-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64 1c8b05df0602365da91ee6a3336fe57525b137706c4ab5675498f662ae1dbcec
wheel ninja ninja-1.11.1.4-py3-none-manylinux_2_12_x86_64.manylinux2010_x86_64 096487995473320de7f65d622c3f1d16c3ad174797602218ca8c967f51ec38a0
wheel ziglang ziglang-0.13.0-py3-none-manylinux_2_12_x86_64.manylinux2010_x86_64.musllinux_1_1_x86_64 3ce0c9f16547e5d61b32e0d226926e9a2552ef4b91fccf7ab5ea1a623a77824b
mkdir "$tools/bin"
for cmd in cc ar; do
  printf '#!/bin/bash\nexec "%s/ziglang/zig" %s "$@"\n' "$tools" "$cmd" > "$tools/bin/$cmd"
done
chmod +x "$tools/bin/"* "$tools/ziglang/zig" "$tools/cmake/data/bin/cmake" "$tools/ninja-1.11.1.4.data/scripts/ninja"
printf '%s\n' "$tools/bin" "$tools/cmake/data/bin" "$tools/ninja-1.11.1.4.data/scripts" >> "$GITHUB_PATH"
echo 'CMAKE_GENERATOR=Ninja' >> "$GITHUB_ENV"
