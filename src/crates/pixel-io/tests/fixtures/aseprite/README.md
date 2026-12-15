# `.aseprite` read-only import fixtures

Self-generated `.aseprite` files used by the read-only importer tests. They are
built from the public Aseprite file format specification; no real artwork or
third-party assets are included.

- `manifest.json` — fixture list. `samples` are structurally valid files with
  expected canvas/frame/layer counts and loss-report codes; `malformed` are
  truncated, corrupt or over-limit inputs expected to return readable errors.
- `*.aseprite` — binary fixtures.
- `real/` — small selected real `.aseprite` files from permissively licensed
  repositories for public CI compatibility tests; see `real/README.md` and
  `real/manifest.json` (source/license/SHA-256/structure). Official Aseprite
  EULA samples are not included.
- Generator/verifier: `scripts/make-aseprite-fixtures.mjs` at the repository
  root:

```bash
node scripts/make-aseprite-fixtures.mjs                # regenerate self-generated fixtures + manifest
node scripts/make-aseprite-fixtures.mjs --verify       # validate header/frame/chunk/zlib structure
node scripts/make-aseprite-fixtures.mjs --verify-real  # validate real samples, SHA-256 and licenses
```

Coverage includes 32-bit RGBA, 16-bit grayscale, 8-bit indexed (new/old/6-bit
palettes), raw/compressed/linked/tilemap cels, layers/groups (nested), layer
flags/opacity/blend modes, cel offsets/opacity/z-index, frame durations, tags
and directions, UTF-8 names, layer UUIDs, color profile, extra chunks
(user data, slice, mask, external files, unknown chunk) and the 1024×1024
canvas boundary, plus malformed/over-limit files for rejection tests.
