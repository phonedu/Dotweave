# `.pxproj` v10 fixtures

Self-generated small `.pxproj` projects for format regression tests. They are
built from the public `schemaVersion = 10` contract and contain no real artwork
or third-party assets.

- `manifest.json` — fixture list with SHA-256, byte size and expected structure
  (`samples` valid projects; `malformed` inputs that must fail with a typed
  `PxprojError`).
- `*.pxproj` — binary fixtures.
- Generator/verifier: `scripts/make-pxproj-fixtures.mjs` at the repository root:

```bash
node scripts/make-pxproj-fixtures.mjs           # regenerate fixtures + manifest + README
node scripts/make-pxproj-fixtures.mjs --verify  # verify committed files against manifest
```

The fixtures are consumed by `src/crates/pixel-io/tests/pxproj_fixtures.rs`
(SHA-256 check, structure/probe assertions, semantic round-trip and resave
determinism for valid files; typed error checks for malformed files).

## Valid samples

| File | Coverage | Features |
|---|---|---|
| `minimal.pxproj` | 4x4, one layer, one frame, one opaque/transparent patterned cel, palette metadata and projectId. | minimal, single-frame, palette-meta, project-id |
| `layers_groups_blends.pxproj` | 8x8, nested groups (G1 under G2), visible/locked/opacity/color labels and all six blend modes. | groups, nested-groups, blend-modes, layer-flags, color-labels, cel-offset |
| `frames_tags_animation.pxproj` | 6x4, four frames with varied durations, four tag directions, three cels (F3 intentionally empty). | multi-frame, frame-durations, tags, tag-directions, empty-frame |
| `linked_cels_offsets.pxproj` | 8x8, two linked cels sharing cels/links/pair.png with different offsets, plus negative and oversized cels. | linked-cels, negative-offset, oversized-cel, cel-outside-canvas |
| `extras_author_background.pxproj` | 4x2, author fields, alpha background, 32-color palette metadata, unknown manifest/palette fields and unknown ZIP assets. | author, background-alpha, palette-32, unknown-manifest-fields, unknown-palette-fields, unknown-zip-assets, project-id |

## Malformed samples

| File | Coverage | Expected rejection |
|---|---|---|
| `bad_schema_v9.pxproj` | Manifest declares older development schemaVersion 9; must be rejected without migration. | InvalidArgument: unsupported schemaVersion 9 / older development schema |
| `bad_schema_v11.pxproj` | Manifest declares future schemaVersion 11; must be rejected as newer than this build. | InvalidArgument: unsupported schemaVersion 11 / newer than this build |
| `duplicate_manifest_key.pxproj` | Manifest JSON repeats the name key; strict JSON parsing must reject duplicate keys. | InvalidArgument: duplicate field / manifest JSON |
| `missing_manifest.pxproj` | ZIP contains palette and cel but no manifest.json entry. | IO: missing zip entry manifest.json |
| `missing_palette.pxproj` | Manifest points at palette.json but the ZIP does not contain it. | InvalidArgument: palette entry palette.json missing |
| `missing_cel_png.pxproj` | Manifest references cels/L1_0.png but the cel PNG is missing from the ZIP. | IO: missing zip entry cels/L1_0.png |
| `unsafe_entry_path.pxproj` | Valid project plus an extra ZIP entry with a ../ path traversal segment. | InvalidArgument: unsafe path segment |
| `bad_color_mode.pxproj` | Manifest declares unsupported colorMode indexed instead of rgba8. | InvalidArgument: unsupported colorMode |
| `cel_path_mismatch.pxproj` | Cel image path is not the frozen v10 canonical cels/<layerId>_<frameIndex>.png path. | InvalidArgument: must be cels/L1_0.png |
| `duplicate_layer_id.pxproj` | Manifest lists the same layer id twice. | InvalidArgument: layer id L1 already exists |
| `truncated.pxproj` | First half of minimal.pxproj bytes; ZIP container is truncated. | IO: (container error) |
