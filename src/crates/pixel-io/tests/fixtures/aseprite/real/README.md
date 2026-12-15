# Real `.aseprite` compatibility samples

Small real `.aseprite` files committed for public CI compatibility regression.
Every file comes from a permissively licensed repository (Apache-2.0 OR MIT,
MIT, or CC0-1.0); full license texts are in `licenses/`. Official Aseprite
`tests/sprites` files (Aseprite EULA) are **not** included.

The samples are test inputs only and are not bundled with the application.
Source repository, commit, path, license, SHA-256 and observed structure are
recorded in `manifest.json`.

| File | Size | Structure | Coverage |
|---|---:|---|---|
| `basic-rgba-1x1-green-srgb.aseprite` | 562 B | 1×1, 1 frame, 1 layer, RGBA | tiny RGBA + sRGB profile |
| `basic-indexed-1x1-green.aseprite` | 556 B | 1×1, 1 frame, 1 layer, indexed | tiny indexed palette |
| `basic-grey-1x1-black.aseprite` | 1014 B | 1×1, 1 frame, 1 layer, grayscale | 16-bit grayscale |
| `key-val-user-data-test.aseprite` | 587 B | 16×16, 1 frame, 1 layer | user data key/value properties |
| `slice-test.aseprite` | 634 B | 32×32, 1 frame, 1 layer | slice chunk |
| `large-palette-test.aseprite` | 2002 B | 32×32, 1 frame, indexed | large palette |
| `complex.aseprite` | 2509 B | 8×8, 9 frames, 26 layers/1 group, 13 cels (6 linked), 6 tags, 3 slices | indexed, groups, linked cels, tags |
| `read-test.aseprite` | 1613 B | 32×32, 7 frames, 11 layers/1 group, 10 cels (6 linked, 1 tilemap), 4 tags | groups, tilemap/user-data/slice loss paths |
| `old-test.aseprite` | 39277 B | 128×128, 42 frames, 6 layers, 146 cels (126 linked, 20 raw) | larger old-format file, raw + linked cels |
| `props.aseprite` | 8538 B | 267×153, 1 frame, 7 layers, 6 compressed cels | real CC0 artwork, non-square canvas |
| `basic_sprite.aseprite` | 88699 B | 42×42, 158 frames, 7 layers, 891 cels, 35 tags | larger real project; over 64-frame limit → reject |

Verify the committed files and licenses:

```bash
node scripts/make-aseprite-fixtures.mjs --verify-real
node scripts/make-aseprite-fixtures.mjs --verify
```

The self-generated structural/malformed corpus is in the parent directory; see
`../README.md`.
