# Isolated CI overflow: phase 1 (default off)

This change defines the trusted reusable workflow only. It does not select,
register, or enable an overflow runner. Existing NAS, hosted, Blacksmith,
mobile EAS, release, and deployment paths remain unchanged.

## Activation requirements

1. Merge this reviewed workflow to protected main, then create a separate
   organization runner group `fpci-fabdesk-overflow`, selected repository
   `fabPlane/fabdesk` only, restricted to
   `fabPlane/fabdesk/.github/workflows/overflow-verify.yml@refs/heads/main`
   (or an immutable reviewed SHA, with callers using that exact ref).
   Verify those settings using the GitHub API before registering any runner.
   Never relax the existing smoke-only canary group.
2. Use a dedicated allowlisted controller with the existing App signing key
   retained on the trusted controller host. Only one-time JIT configurations
   go to fresh, isolated KVM guests. No host mounts, host Docker socket,
   private network, metadata, or Tailscale access. Start with one slot and
   prove simultaneous queued jobs drain through different guests.
3. A second PR wires ordinary Core/Mobile verification to the protected
   reusable workflow with a fresh capacity signal. A required hosted
   aggregator must preserve the existing "Core verification" status context
   and fail if the selected path fails or skips unexpectedly. Forks remain
   hosted; release, EAS, deploy and signing jobs never opt into overflow.
   Keep the capacity variable unset until the real runner and access tests
   pass. Do not set it on the strength of a successful smoke job alone.
4. Verify the group prevents unrelated workflows and fork PRs from claiming
   a runner, validate multi-job queue/recycle behavior, then turn on the
   bounded pool. Withdrawing the capacity signal stops new assignment;
   drain jobs already selected before removing working slots.

The trusted workflow currently copies the existing Core and Mobile verification
steps, without inherited secrets and with checkout credential persistence off.
Review parity whenever normal verification changes. Do not use these jobs for
releases or EAS.

Run `python3 scripts/test-overflow-workflow.py` and actionlint before review.
