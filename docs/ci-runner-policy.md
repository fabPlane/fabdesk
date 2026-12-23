# Linux runs on the NAS

Linux jobs use the labels `self-hosted`, `Linux`, `X64`, `tf-nas-ephemeral`
and `fabdesk` directly. They queue when the NAS is busy or offline, subject
to normal Actions queue limits. There is no capacity probe, selector job or
hosted fallback. Old runner variables have no effect.

Fork pull requests skip Linux jobs that would execute their code on the
private network. Run the same checks on a reviewed same-repository branch
before merging a fork contribution. A skipped check provides no test result.

Trusted Native MCP, board engines, assembly preview and Desktop packaging use the shared Mac mini.
Windows jobs and isolated macOS checks use Blacksmith. Run
`python3 scripts/test-runner-selection.py` and actionlint after workflow edits.

## Tools on ephemeral Linux workers

The main CI and mobile verification jobs install Bun 1.4.0 with `oven-sh/setup-bun`. If that
step fails, it downloads the same Linux X64 release archive through GitHub's
release asset API, checks its pinned SHA256, and adds the extracted binary to
the job's PATH, including the `bunx` alias used by Expo. A failed download or checksum still fails CI. This handles the
release download edge returning HTTP 504 without changing the Bun version or
disabling tests. The tool setup regression check exercises the actual fallback
and rejects corrupted archives and unsupported architectures.

NAS jobs must configure the tools they use instead of assuming the hosted image
contains them. Release version metadata uses the configured Bun runtime. Release
and security jobs install GitHub CLI 2.102.0 from its official Linux X64 archive
through the GitHub release asset API,
verify the pinned SHA256, and add only the job's temporary directory to PATH.
This requires no sudo, runner image change, or new credential. The release step
is shared with YAML aliases so the website handoff can keep its empty token
permissions and avoid a checkout.

Run `bun run scripts/test-ci-tools.ts` to exercise the actual workflow commands
with Node and gh absent from PATH. It checks version outputs, the verified
archive, all release consumers, rejection of a corrupt archive, and unsupported
architectures. On Linux it also executes the installed CLI's version command;
on other platforms it verifies the Linux binary without executing it. The test
never creates issues, releases, or workflow dispatches.

## Additional job requirements

TraceMaker script tests extract checksum-pinned CMake, Ninja and Zig binaries
into job storage. The weekly native build requires a Docker-capable NAS runner
for its Ubuntu container. Linux installer checks need a disposable worker
with sudo, apt and FUSE. Missing prerequisites fail the job on the NAS.
