# Isolated CI overflow (default off)

This change defines the trusted reusable workflow and opt-in routing for
ordinary Core and Mobile verification. No heartbeat is set by this change.
All other workflows keep their existing runner outputs, including mobile EAS,
release, signing and deploy. Fork PRs stay hosted.

## Activation requirements

1. The group `fpci-fabdesk-overflow` is restricted to only
   `fabPlane/fabdesk` and the reviewed immutable workflow
   `fabPlane/fabdesk/.github/workflows/overflow-verify.yml@5339e0db501bfc31ae11505f88a74e35c817d3fb`.
   Both callers use that exact SHA. Keep the commit reachable; use a merge
   commit so the pinned revision remains in main history. For later workflow
   changes, review and update the caller pin and group allowlist coherently.
   Never widen the smoke-only canary group or grant other workflows access.
2. The trusted controller keeps the existing App signing key on tf-nas
   and mints a downscoped installation token (FabDesk variables and
   organization runner administration only). Only single-job JIT configurations
   cross the forced-command SSH link to hyper-ms-lin. Fresh isolated KVM guests
   receive no private LAN/Tailscale access, signing credentials or host mounts.
3. A fresh NAS idle signal still wins over overflow. Explicit Blacksmith or
   GitHub-hosted overrides still win. For eligible ordinary verification
   only, a fresh `HYPER_MS_LIN_IDLE_HEARTBEAT` (at most 20 seconds old) can
   select the immutable protected reusable workflow. The selector's normal
   runner output remains unchanged for other jobs. The hosted aggregator
   preserves required check name `Core verification` and rejects failed,
   canceled, or skipped selected paths.
4. Keep the overflow heartbeat unset until actual Core and Mobile canaries
   complete, guest isolation and restricted group access are verified, and
   a fresh disposable runner can recycle and accept another job. Keep the
   controller recycling already selected jobs even after idle capacity
   falls to zero. Withdrawing the heartbeat stops new assignments; confirm
   queued work has drained before stopping the controller.

The protected workflow copies the existing Core and Mobile verification
steps with contents-read and no inherited secrets or persisted checkout
credentials. Review parity whenever normal verification changes. Do not use
these jobs for releases or EAS.

Validate `python3 scripts/test-runner-selection.py`,
`python3 scripts/test-overflow-workflow.py` and actionlint.
