//! `.aseprite` binary parser tests: fixture corpus, real samples, malformed
//! inputs and limit boundaries.

use std::fs;
use std::io::Write;
use std::path::PathBuf;

use flate2::write::ZlibEncoder;
use flate2::Compression;
use pixel_io::{
    parse_aseprite, AsepriteCelData, AsepriteChunk, AsepriteDepth, AsepriteError, AsepriteFile,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

const HEADER_MAGIC: u16 = 0xa5e0;
const FRAME_MAGIC: u16 = 0xf1fa;

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join("aseprite")
}

fn read_json(path: &PathBuf) -> Value {
    let text = fs::read_to_string(path).unwrap();
    serde_json::from_str(&text).unwrap()
}

fn number(value: &Value, key: &str) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap()
}

fn chunk_counts(file: &AsepriteFile) -> (usize, usize, usize, usize, usize, usize) {
    let mut layers = 0;
    let mut cels = 0;
    let mut raw = 0;
    let mut compressed = 0;
    let mut linked = 0;
    let mut tilemap = 0;
    for frame in &file.frames {
        for chunk in &frame.chunks {
            match chunk {
                AsepriteChunk::Layer(_) => layers += 1,
                AsepriteChunk::Cel(cel) => {
                    cels += 1;
                    match cel.data {
                        AsepriteCelData::Raw { .. } => raw += 1,
                        AsepriteCelData::Compressed { .. } => compressed += 1,
                        AsepriteCelData::Linked { .. } => linked += 1,
                        AsepriteCelData::Tilemap { .. } => tilemap += 1,
                    }
                }
                _ => {}
            }
        }
    }
    (layers, cels, raw, compressed, linked, tilemap)
}

fn tag_count(file: &AsepriteFile) -> usize {
    file.frames
        .iter()
        .flat_map(|frame| frame.chunks.iter())
        .map(|chunk| match chunk {
            AsepriteChunk::Tags(tags) => tags.len(),
            _ => 0,
        })
        .sum()
}

fn palette_entry_count(file: &AsepriteFile) -> usize {
    let mut count = 0;
    for frame in &file.frames {
        for chunk in &frame.chunks {
            match chunk {
                AsepriteChunk::Palette(palette) => count = palette.entries.len(),
                AsepriteChunk::OldPalette(palette) => count = palette.entries.len(),
                _ => {}
            }
        }
    }
    count
}

#[test]
fn self_generated_valid_fixtures_parse_and_match_manifest() {
    let dir = fixtures_dir();
    let manifest = read_json(&dir.join("manifest.json"));
    let samples = manifest["samples"].as_array().unwrap();
    assert!(!samples.is_empty());
    for sample in samples {
        let file_name = sample["file"].as_str().unwrap();
        let bytes = fs::read(dir.join(file_name)).unwrap();
        let parsed = parse_aseprite(&bytes)
            .unwrap_or_else(|error| panic!("{file_name}: unexpected error {error}"));
        let expected = &sample["expected"];
        assert_eq!(
            parsed.width() as u64,
            number(expected, "width"),
            "{file_name}"
        );
        assert_eq!(
            parsed.height() as u64,
            number(expected, "height"),
            "{file_name}"
        );
        assert_eq!(
            u64::from(parsed.header.depth.bits()),
            number(expected, "depth"),
            "{file_name}"
        );
        assert_eq!(
            parsed.frame_count() as u64,
            number(expected, "frames"),
            "{file_name}"
        );

        let first_frame_layers = parsed.frames[0]
            .chunks
            .iter()
            .filter(|chunk| matches!(chunk, AsepriteChunk::Layer(_)))
            .count();
        assert_eq!(
            first_frame_layers as u64,
            number(expected, "layers"),
            "{file_name}: first-frame layer count"
        );
        let first_frame_groups = parsed.frames[0]
            .chunks
            .iter()
            .filter(|chunk| matches!(chunk, AsepriteChunk::Layer(layer) if layer.layer_type == 1))
            .count();
        assert_eq!(
            first_frame_groups as u64,
            number(expected, "groups"),
            "{file_name}: group count"
        );

        let (_layers, cels, _raw, _compressed, linked, _tilemap) = chunk_counts(&parsed);
        assert_eq!(cels as u64, number(expected, "cels"), "{file_name}");
        assert_eq!(
            linked as u64,
            number(expected, "linkedCels"),
            "{file_name}: linked cels"
        );
        assert_eq!(
            tag_count(&parsed) as u64,
            number(expected, "tags"),
            "{file_name}: tags"
        );
        if !expected["paletteColors"].is_null() {
            assert!(
                palette_entry_count(&parsed) > 0,
                "{file_name}: expected a parsed palette"
            );
        }
    }
}

#[test]
fn self_generated_malformed_fixtures_return_expected_error_codes() {
    let dir = fixtures_dir();
    let manifest = read_json(&dir.join("manifest.json"));
    let malformed = manifest["malformed"].as_array().unwrap();
    assert!(!malformed.is_empty());
    for sample in malformed {
        let file_name = sample["file"].as_str().unwrap();
        let expected_code = sample["expectedError"].as_str().unwrap();
        let bytes = fs::read(dir.join(file_name)).unwrap();
        let error = parse_aseprite(&bytes)
            .err()
            .unwrap_or_else(|| panic!("{file_name}: expected error {expected_code}"));
        assert_eq!(error.code(), expected_code, "{file_name}: {error}");
        assert!(
            !error.message().is_empty(),
            "{file_name}: empty error message"
        );
    }
}

#[test]
fn real_fixtures_parse_and_match_manifest() {
    let dir = fixtures_dir().join("real");
    let manifest = read_json(&dir.join("manifest.json"));
    let samples = manifest["samples"].as_array().unwrap();
    assert!(!samples.is_empty());
    for sample in samples {
        let file_name = sample["file"].as_str().unwrap();
        let bytes = fs::read(dir.join(file_name)).unwrap();
        let observed = &sample["observed"];
        assert_eq!(
            bytes.len() as u64,
            number(observed, "bytes"),
            "{file_name}: bytes"
        );
        let digest = Sha256::digest(&bytes);
        let sha: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(
            sha,
            observed["sha256"].as_str().unwrap(),
            "{file_name}: sha256"
        );
        if file_name == "basic_sprite.aseprite" {
            let error = parse_aseprite(&bytes).expect_err("over-limit sample must fail");
            assert_eq!(error.code(), "too-many-frames", "{file_name}: {error}");
            assert_eq!(number(observed, "frames"), 158);
            continue;
        }
        let parsed = parse_aseprite(&bytes)
            .unwrap_or_else(|error| panic!("{file_name}: unexpected error {error}"));
        assert_eq!(
            parsed.width() as u64,
            number(observed, "width"),
            "{file_name}"
        );
        assert_eq!(
            parsed.height() as u64,
            number(observed, "height"),
            "{file_name}"
        );
        assert_eq!(
            u64::from(parsed.header.depth.bits()),
            number(observed, "depth"),
            "{file_name}"
        );
        assert_eq!(
            parsed.frame_count() as u64,
            number(observed, "frames"),
            "{file_name}"
        );

        let (layers, cels, raw, compressed, linked, tilemap) = chunk_counts(&parsed);
        assert_eq!(
            layers as u64,
            number(observed, "layers"),
            "{file_name}: layers"
        );
        assert_eq!(cels as u64, number(observed, "cels"), "{file_name}: cels");
        assert_eq!(raw as u64, number(observed, "raw"), "{file_name}: raw cels");
        assert_eq!(
            compressed as u64,
            number(observed, "compressed"),
            "{file_name}: compressed cels"
        );
        assert_eq!(
            linked as u64,
            number(observed, "linked"),
            "{file_name}: linked cels"
        );
        assert_eq!(
            tilemap as u64,
            number(observed, "tilemap"),
            "{file_name}: tilemap cels"
        );
        assert_eq!(
            tag_count(&parsed) as u64,
            number(observed, "tags"),
            "{file_name}: tags"
        );
    }
}

fn u16le(value: u16) -> [u8; 2] {
    value.to_le_bytes()
}

fn u32le(value: u32) -> [u8; 4] {
    value.to_le_bytes()
}

fn chunk(kind: u16, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&u32le(6 + payload.len() as u32));
    out.extend_from_slice(&u16le(kind));
    out.extend_from_slice(payload);
    out
}

fn layer_payload(name: &[u8], layer_type: u16, child_level: u16) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&u16le(3));
    out.extend_from_slice(&u16le(layer_type));
    out.extend_from_slice(&u16le(child_level));
    out.extend_from_slice(&u16le(0));
    out.extend_from_slice(&u16le(0));
    out.extend_from_slice(&u16le(0));
    out.push(255);
    out.extend_from_slice(&[0, 0, 0]);
    out.extend_from_slice(&u16le(name.len() as u16));
    out.extend_from_slice(name);
    out
}

fn layer_chunk(name: &[u8], child_level: u16) -> Vec<u8> {
    chunk(0x2004, &layer_payload(name, 0, child_level))
}

fn cel_raw_payload(width: u16, height: u16, pixels: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&u16le(0)); // layer index
    out.extend_from_slice(&0i16.to_le_bytes()); // x
    out.extend_from_slice(&0i16.to_le_bytes()); // y
    out.push(255); // opacity
    out.extend_from_slice(&u16le(0)); // raw cel
    out.extend_from_slice(&0i16.to_le_bytes()); // z-index
    out.extend_from_slice(&[0u8; 5]);
    out.extend_from_slice(&u16le(width));
    out.extend_from_slice(&u16le(height));
    out.extend_from_slice(pixels);
    out
}

fn cel_compressed_payload(width: u16, height: u16, zlib_data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&u16le(0));
    out.extend_from_slice(&0i16.to_le_bytes());
    out.extend_from_slice(&0i16.to_le_bytes());
    out.push(255);
    out.extend_from_slice(&u16le(2));
    out.extend_from_slice(&0i16.to_le_bytes());
    out.extend_from_slice(&[0u8; 5]);
    out.extend_from_slice(&u16le(width));
    out.extend_from_slice(&u16le(height));
    out.extend_from_slice(zlib_data);
    out
}

fn frame_bytes(duration_ms: u16, old_count: u16, new_count: u32, chunks: &[Vec<u8>]) -> Vec<u8> {
    let body_len: usize = chunks.iter().map(Vec::len).sum();
    let mut out = Vec::new();
    out.extend_from_slice(&u32le((16 + body_len) as u32));
    out.extend_from_slice(&u16le(FRAME_MAGIC));
    out.extend_from_slice(&u16le(old_count));
    out.extend_from_slice(&u16le(duration_ms));
    out.extend_from_slice(&[0, 0]);
    out.extend_from_slice(&u32le(new_count));
    for chunk in chunks {
        out.extend_from_slice(chunk);
    }
    out
}

fn file_from_frames(
    width: u16,
    height: u16,
    depth_bits: u16,
    header_frames: Option<u16>,
    frames: &[Vec<u8>],
) -> Vec<u8> {
    let body_len: usize = frames.iter().map(Vec::len).sum();
    let mut header = vec![0u8; 128];
    header[0..4].copy_from_slice(&u32le((128 + body_len) as u32));
    header[4..6].copy_from_slice(&u16le(HEADER_MAGIC));
    header[6..8].copy_from_slice(&u16le(header_frames.unwrap_or(frames.len() as u16)));
    header[8..10].copy_from_slice(&u16le(width));
    header[10..12].copy_from_slice(&u16le(height));
    header[12..14].copy_from_slice(&u16le(depth_bits));
    header[14..18].copy_from_slice(&u32le(3));
    header[18..20].copy_from_slice(&u16le(100));
    header[28] = 0;
    header[32..34].copy_from_slice(&u16le(0));
    header[34] = 1;
    header[35] = 1;
    header[40..42].copy_from_slice(&u16le(16));
    header[42..44].copy_from_slice(&u16le(16));
    let mut out = header;
    for frame in frames {
        out.extend_from_slice(frame);
    }
    out
}

fn minimal_file(chunks: &[Vec<u8>]) -> Vec<u8> {
    file_from_frames(
        1,
        1,
        32,
        None,
        &[frame_bytes(100, chunks.len() as u16, 0, chunks)],
    )
}

fn assert_code(result: Result<AsepriteFile, AsepriteError>, expected: &str) {
    let error = result.expect_err("expected a parse error");
    assert_eq!(error.code(), expected, "{error}");
    assert!(!error.message().is_empty());
}

#[test]
fn header_file_size_is_reference_only() {
    let chunk = cel_path_chunk();
    let mut bytes = minimal_file(&[layer_chunk(b"L", 0), chunk]);
    bytes[0..4].copy_from_slice(&u32le(0));
    let parsed = parse_aseprite(&bytes).unwrap();
    assert_eq!(parsed.header.file_size, 0);
    assert_eq!(parsed.frame_count(), 1);
}

fn cel_path_chunk() -> Vec<u8> {
    let pixels = [10u8, 20, 30, 255];
    chunk(0x2005, &cel_raw_payload(1, 1, &pixels))
}

#[test]
fn rejects_too_many_frames_before_reading_frames() {
    let bytes = file_from_frames(1, 1, 32, Some(65), &[]);
    assert_code(parse_aseprite(&bytes), "too-many-frames");
}

#[test]
fn rejects_group_depth_above_limit() {
    let bytes = minimal_file(&[layer_chunk(b"G", 9)]);
    assert_code(parse_aseprite(&bytes), "group-depth-exceeded");
}

#[test]
fn rejects_too_many_chunks_per_frame() {
    let frame = frame_bytes(100, 1025, 0, &[]);
    let bytes = file_from_frames(1, 1, 32, None, &[frame]);
    assert_code(parse_aseprite(&bytes), "too-many-chunks");
}

#[test]
fn rejects_frame_smaller_than_frame_header() {
    let mut frame = frame_bytes(100, 0, 0, &[]);
    frame[0..4].copy_from_slice(&u32le(12));
    let bytes = file_from_frames(1, 1, 32, None, &[frame]);
    assert_code(parse_aseprite(&bytes), "invalid-frame-size");
}

#[test]
fn rejects_trailing_bytes_after_frames() {
    let mut bytes = minimal_file(&[layer_chunk(b"L", 0)]);
    bytes.push(0);
    assert_code(parse_aseprite(&bytes), "trailing-bytes");
}

#[test]
fn rejects_raw_cel_length_mismatch() {
    let cel = chunk(0x2005, &cel_raw_payload(1, 1, &[1, 2, 3]));
    let bytes = minimal_file(&[layer_chunk(b"L", 0), cel]);
    assert_code(parse_aseprite(&bytes), "invalid-cel");
}

#[test]
fn rejects_zlib_stream_that_expands_past_expected_pixels() {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(&vec![0u8; 1024 * 1024]).unwrap();
    let compressed = encoder.finish().unwrap();
    // Declares a 1x1 RGBA cel (4 bytes) but the stream expands to 1 MiB.
    let cel = chunk(0x2005, &cel_compressed_payload(1, 1, &compressed));
    let bytes = minimal_file(&[layer_chunk(b"L", 0), cel]);
    assert_code(parse_aseprite(&bytes), "decompressed-size-mismatch");
}

fn cel_linked_payload(extra: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&u16le(0)); // layer index
    out.extend_from_slice(&0i16.to_le_bytes());
    out.extend_from_slice(&0i16.to_le_bytes());
    out.push(255);
    out.extend_from_slice(&u16le(1)); // linked cel
    out.extend_from_slice(&0i16.to_le_bytes());
    out.extend_from_slice(&[0u8; 5]);
    out.extend_from_slice(&u16le(0)); // frame position
    out.extend_from_slice(extra);
    out
}

fn cel_linked_chunk() -> Vec<u8> {
    chunk(0x2005, &cel_linked_payload(&[]))
}

fn cel_tilemap_payload(bits_per_tile: u16) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&u16le(0));
    out.extend_from_slice(&0i16.to_le_bytes());
    out.extend_from_slice(&0i16.to_le_bytes());
    out.push(255);
    out.extend_from_slice(&u16le(3)); // tilemap cel
    out.extend_from_slice(&0i16.to_le_bytes());
    out.extend_from_slice(&[0u8; 5]);
    out.extend_from_slice(&u16le(2)); // width tiles
    out.extend_from_slice(&u16le(2)); // height tiles
    out.extend_from_slice(&u16le(bits_per_tile));
    out.extend_from_slice(&[0u8; 16]); // bitmask
    out.extend_from_slice(&[0u8; 10]); // reserved
    out
}

#[test]
fn rejects_too_many_cels_across_frames() {
    let chunks = vec![cel_linked_chunk(); 1024];
    let frame = frame_bytes(100, 1024, 0, &chunks);
    let frames = vec![frame; 5];
    let bytes = file_from_frames(1, 1, 32, None, &frames);
    assert_code(parse_aseprite(&bytes), "too-many-cels");
}

#[test]
fn rejects_layer_limit_across_frames() {
    let chunks = vec![layer_chunk(b"L", 0); 33];
    let frame = frame_bytes(100, 33, 0, &chunks);
    let bytes = file_from_frames(1, 1, 32, None, &[frame.clone(), frame]);
    assert_code(parse_aseprite(&bytes), "too-many-layers");
}

#[test]
fn accepts_group_depth_at_limit() {
    let bytes = minimal_file(&[layer_chunk(b"G", 8)]);
    let parsed = parse_aseprite(&bytes).unwrap();
    match &parsed.frames[0].chunks[0] {
        AsepriteChunk::Layer(layer) => assert_eq!(layer.child_level, 8),
        other => panic!("expected layer, got {other:?}"),
    }
}

#[test]
fn rejects_chunk_smaller_than_its_header() {
    let header = [5, 0, 0, 0, 0x34, 0x12];
    let frame = frame_bytes(100, 1, 0, &[header.to_vec()]);
    let bytes = file_from_frames(1, 1, 32, None, &[frame]);
    assert_code(parse_aseprite(&bytes), "chunk-out-of-bounds");
}

#[test]
fn rejects_chunk_overrunning_its_frame() {
    let mut header = Vec::new();
    header.extend_from_slice(&u32le(100));
    header.extend_from_slice(&u16le(0x1234));
    let frame = frame_bytes(100, 1, 0, &[header]);
    let bytes = file_from_frames(1, 1, 32, None, &[frame]);
    assert_code(parse_aseprite(&bytes), "chunk-out-of-bounds");
}

#[test]
fn rejects_trailing_bytes_inside_a_frame() {
    let chunk = layer_chunk(b"L", 0);
    let mut frame = Vec::new();
    frame.extend_from_slice(&u32le((16 + chunk.len() + 1) as u32));
    frame.extend_from_slice(&u16le(FRAME_MAGIC));
    frame.extend_from_slice(&u16le(1));
    frame.extend_from_slice(&u16le(100));
    frame.extend_from_slice(&[0, 0]);
    frame.extend_from_slice(&u32le(0));
    frame.extend_from_slice(&chunk);
    frame.push(0);
    let bytes = file_from_frames(1, 1, 32, None, &[frame]);
    assert_code(parse_aseprite(&bytes), "frame-size-mismatch");
}

#[test]
fn rejects_linked_cel_with_wrong_payload_length() {
    let cel = chunk(0x2005, &cel_linked_payload(&[0]));
    let bytes = minimal_file(&[layer_chunk(b"L", 0), cel]);
    assert_code(parse_aseprite(&bytes), "invalid-cel");
}

#[test]
fn parses_tilemap_cel_metadata_and_rejects_bad_bits() {
    let bytes = minimal_file(&[
        layer_chunk(b"T", 0),
        chunk(0x2005, &cel_tilemap_payload(16)),
    ]);
    let parsed = parse_aseprite(&bytes).unwrap();
    match &parsed.frames[0].chunks[1] {
        AsepriteChunk::Cel(cel) => match cel.data {
            AsepriteCelData::Tilemap {
                width,
                height,
                bits_per_tile,
            } => {
                assert_eq!((width, height, bits_per_tile), (2, 2, 16));
            }
            ref other => panic!("expected tilemap cel, got {other:?}"),
        },
        other => panic!("expected cel, got {other:?}"),
    }

    let bad = minimal_file(&[
        layer_chunk(b"T", 0),
        chunk(0x2005, &cel_tilemap_payload(24)),
    ]);
    assert_code(parse_aseprite(&bad), "invalid-cel");
}

#[test]
fn rejects_palette_over_entry_limit() {
    let mut payload = Vec::new();
    payload.extend_from_slice(&u32le(4097));
    payload.extend_from_slice(&u32le(0));
    payload.extend_from_slice(&u32le(4096));
    payload.extend_from_slice(&[0u8; 8]);
    let bytes = minimal_file(&[chunk(0x2019, &payload)]);
    assert_code(parse_aseprite(&bytes), "palette-too-large");
}

#[test]
fn old_palette_count_zero_means_256_entries() {
    let mut payload = Vec::new();
    payload.extend_from_slice(&u16le(1)); // packet count
    payload.push(0); // skip
    payload.push(0); // 0 means 256 colors
    payload.extend_from_slice(&vec![7u8; 256 * 3]);
    let bytes = minimal_file(&[chunk(0x0004, &payload)]);
    let parsed = parse_aseprite(&bytes).unwrap();
    match &parsed.frames[0].chunks[0] {
        AsepriteChunk::OldPalette(palette) => {
            assert!(!palette.six_bit);
            assert_eq!(palette.entries.len(), 256);
            assert_eq!(palette.entries[0], [7, 7, 7]);
            assert_eq!(palette.indices[0], 0);
            assert_eq!(palette.indices[255], 255);
        }
        other => panic!("expected old palette, got {other:?}"),
    }
}

#[test]
fn old_palette_packet_skip_preserves_palette_indices() {
    let mut payload = Vec::new();
    payload.extend_from_slice(&u16le(2)); // two packets
    payload.push(0); // packet 1 skip 0
    payload.push(2); // packet 1 has 2 colors
    payload.extend_from_slice(&[1, 2, 3, 4, 5, 6]);
    payload.push(2); // packet 2 skips 2 entries (indices 2, 3)
    payload.push(1); // packet 2 has 1 color at index 4
    payload.extend_from_slice(&[7, 8, 9]);
    let bytes = minimal_file(&[chunk(0x0004, &payload)]);
    let parsed = parse_aseprite(&bytes).unwrap();
    match &parsed.frames[0].chunks[0] {
        AsepriteChunk::OldPalette(palette) => {
            assert_eq!(palette.entries, vec![[1, 2, 3], [4, 5, 6], [7, 8, 9]]);
            assert_eq!(palette.indices, vec![0, 1, 4]);
        }
        other => panic!("expected old palette, got {other:?}"),
    }
}

#[test]
fn rejects_tag_direction_above_three() {
    let mut payload = Vec::new();
    payload.extend_from_slice(&u16le(1)); // one tag
    payload.extend_from_slice(&[0u8; 8]);
    payload.extend_from_slice(&u16le(0)); // from
    payload.extend_from_slice(&u16le(0)); // to
    payload.push(4); // invalid direction
    payload.extend_from_slice(&u16le(0)); // repeat
    payload.extend_from_slice(&[0u8; 6]);
    payload.extend_from_slice(&[1, 2, 3]); // legacy color
    payload.push(0); // extra byte
    payload.extend_from_slice(&u16le(1));
    payload.push(b't');
    let bytes = minimal_file(&[chunk(0x2018, &payload)]);
    assert_code(parse_aseprite(&bytes), "invalid-tags");
}

#[test]
fn legacy_0x000b_palette_parses_as_six_bit_vga() {
    let mut payload = Vec::new();
    payload.extend_from_slice(&u16le(1));
    payload.push(0); // skip
    payload.push(2); // two colors
    payload.extend_from_slice(&[63, 0, 32, 63, 63, 63]);
    let bytes = minimal_file(&[chunk(0x000b, &payload)]);
    let parsed = parse_aseprite(&bytes).unwrap();
    match &parsed.frames[0].chunks[0] {
        AsepriteChunk::OldPalette(palette) => {
            assert!(palette.six_bit);
            assert!(palette.legacy_vga);
            assert_eq!(palette.entries, vec![[63, 0, 32], [63, 63, 63]]);
            assert_eq!(palette.indices, vec![0, 1]);
            assert_eq!(parsed.frames[0].chunks[0].kind(), 0x000b);
        }
        other => panic!("expected old palette, got {other:?}"),
    }
}

#[test]
fn depth_bytes_are_stable() {
    assert_eq!(AsepriteDepth::Indexed8.bits(), 8);
    assert_eq!(AsepriteDepth::Indexed8.bytes_per_pixel(), 1);
    assert_eq!(AsepriteDepth::Grayscale16.bits(), 16);
    assert_eq!(AsepriteDepth::Grayscale16.bytes_per_pixel(), 2);
    assert_eq!(AsepriteDepth::Rgba32.bits(), 32);
    assert_eq!(AsepriteDepth::Rgba32.bytes_per_pixel(), 4);
}
