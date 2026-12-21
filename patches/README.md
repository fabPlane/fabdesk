# tar stream consumer migration

The root `tar@^7` override pins tar 8.0.5 to address tar7 advisories. Tar8 needs
Node >=22. Its `extract` takes an `input` async iterable instead of returning a
Node writable stream. `node-gyp@12.4.0.patch` changes only its downloaded-header
pipeline's destination, keeping the checksum transform, strip, filter and warning
handler. File-based extraction stays unchanged.

The standalone mobile tree has the same override and an exact @expo/cli patch
in `apps/mobile/patches`; it preserves the checksum transform and all extraction
options, including file selection and entry renaming. Remove these patches when
upstream consumers support tar8. Do not replace them with a tar8 override alone.

`scripts/test/tar-consumers.test.ts` runs installed consumers with a local archive
and HTTP server. Its fixture can also run directly with Node 22 or Bun:
`node scripts/test/fixtures/tar-consumers.cjs node-gyp` (or `expo`). Expo coverage
requires the standalone mobile install and is skipped when that tree is absent.
