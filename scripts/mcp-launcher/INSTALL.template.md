# Set up fabPlane MCP for a new PCB

Use the supplied Linux x64 archive next to this file. Run the block from
that folder with Node.js 22+ and GNU tar. Set `PROJECT` to the absolute
path of the requested **new** design, defaulting to `$HOME/my-board`.
If it already exists, preserve it. Resume only if it is the same project
you created earlier. Never replace an existing design or client settings.

```sh
(
set -eu
project="${PROJECT:-$HOME/my-board}"
archive="@ARCHIVE@"
root="$HOME/.local/share/fabplane/mcp/@VERSION@"
test "$(uname -sm)" = "Linux x86_64" || { echo "This package requires Linux x64" >&2; exit 1; }
case "$project" in /*) ;; *) echo "Use an absolute project path" >&2; exit 1 ;; esac
node -e 'if (Number(process.versions.node.split(".")[0]) < 22) throw Error("Node.js 22+ required")'
printf '%s  %s\n' '@SHA256@' "$archive" | sha256sum -c -
if [ ! -d "$root" ]; then
  mkdir -p "$(dirname "$root")"
  stage=$(mktemp -d "$root.XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  tar -xzf "$archive" --strip-components=1 -C "$stage"
  mv -T --no-clobber "$stage" "$root"
fi
mcp="$root/launch.mjs"
if [ ! -e "$project" ]; then
  node "$mcp" doctor
  node "$mcp" init "$project" >/dev/null
fi
for file in fabdesk.json .mcp.json .codex/config.toml; do
  test -f "$project/$file" || { echo "Missing $file in $project. Choose a new folder." >&2; exit 1; }
done
node "$mcp" doctor "$project"
)
```

On success, open that folder in Claude Code or Codex. The project already
has both MCP settings. Leave trust prompts to the user. If this session
cannot reload tools, tell the user which folder to reopen. Call
`fabplane_status` through the client and confirm the project and edit access
before starting the requested design. If setup fails, report the failed
check and stop. No Desktop install, global registration or login is needed.
