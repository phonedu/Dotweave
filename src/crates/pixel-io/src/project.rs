//! `.pxproj` project save/open.
//!
//! The on-disk container is a ZIP with `manifest.json`, `palette.json`, and one
//! canvas-sized 8-bit RGBA PNG per cel under `cels/<layerId>_<frameIndex>.png`;
//! linked cels share `cels/links/<groupId>.png` (see
//! `docs/ARCHITECTURE.md`). Unknown safe ZIP entries are
//! preserved byte-for-byte across open/save.
//!
//! - `save` builds the whole ZIP in memory first, writes it to a temporary file
//!   in the target directory, then atomically renames it over the target, so a
//!   failed save never corrupts an existing project.
//! - `open` validates the container and every referenced image; any violation
//!   maps to [`PxprojError::IO`] (unreadable container / undecodable PNG) or
//!   [`PxprojError::InvalidArgument`] (schema/reference/size/cap violation).
//!   No path in this crate panics on malformed input.
//! - Reading enforces the resource limits in [`crate::limits`] (entry count,
//!   per-entry and total decompressed size, manifest/palette JSON size) and
//!   rejects unsafe ZIP entry names (`..`, absolute paths, `\`, `:`, empty
//!   segments) before any entry is decompressed.
//! - `save` checks the read-side entry/decoded budgets before writing, so an
//!   export this build could not reopen is rejected instead.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Cursor, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use pixel_core::document::DocumentAuthor;
use pixel_core::{
    Cel, Color, Document, Frame, IVec2, Image, Layer, Palette, Size2, Tag, TagDirection,
};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::error::{PxprojError, Result};
use crate::limits::{
    MAX_ARCHIVE_BYTES, MAX_ENTRY_BYTES, MAX_ENTRY_COMPRESSED_BYTES, MAX_ENTRY_NAME_BYTES,
    MAX_MANIFEST_BYTES, MAX_PALETTE_BYTES, MAX_TOTAL_DECODED_BYTES, MAX_TOTAL_UNCOMPRESSED_BYTES,
    MAX_ZIP_ENTRIES,
};
use crate::manifest::{
    declared_schema_version, parse_json_strict, validate_manifest_header, Canvas, CelEntry,
    FrameEntry, LayerEntry, Manifest, PaletteFile, TagEntry, CELS_DIR, MANIFEST_ENTRY,
    PALETTE_ENTRY, SCHEMA_VERSION,
};
use crate::png::{decode_rgba8, encode_rgba8};

/// Serialize a document to `.pxproj` bytes (in-memory).
pub fn to_bytes(document: &Document) -> Result<Vec<u8>> {
    let manifest = build_manifest(document)?;
    let mut manifest_value = serde_json::to_value(&manifest)
        .map_err(|e| PxprojError::invalid_argument(format!("manifest serialization: {e}")))?;
    // Fields this version does not understand were captured on load; put back
    // the ones the rebuilt manifest no longer has.
    if let Some(extras) = document.format_extras() {
        let mut old = serde_json::from_str::<serde_json::Value>(extras).map_err(|e| {
            PxprojError::invalid_argument(format!("format extras is not valid JSON: {e}"))
        })?;
        // Known optional fields are owned by Document, including their
        // omission (None/cleared). Do not resurrect an old value just because
        // the rebuilt manifest skipped the key.
        strip_known_optional_fields(&mut old);
        if document.author().is_none() {
            if let Some(map) = old.as_object_mut() {
                map.remove("author");
            }
        }
        // `tags` is omitted when empty; never merge the old array back then,
        // or a removed endpoint could produce an unreadable file.
        if manifest_value.get("tags").is_none() {
            if let Some(map) = old.as_object_mut() {
                map.remove("tags");
            }
        }
        merge_unknown_fields(&mut manifest_value, &old);
    }
    let manifest_json = serde_json::to_vec(&manifest_value)
        .map_err(|e| PxprojError::invalid_argument(format!("manifest serialization: {e}")))?;
    let palette_file = PaletteFile {
        colors: document
            .palette()
            .colors()
            .iter()
            .map(|c| crate::manifest::color_to_hex(*c))
            .collect(),
        name: document.palette().name().map(str::to_string),
        columns: document.palette().columns(),
    };
    let mut palette_value = serde_json::to_value(&palette_file)
        .map_err(|e| PxprojError::invalid_argument(format!("palette serialization: {e}")))?;
    if let Some(extras) = document.palette_extras() {
        let mut old = serde_json::from_str::<serde_json::Value>(extras).map_err(|e| {
            PxprojError::invalid_argument(format!("palette extras is not valid JSON: {e}"))
        })?;
        // Known optional fields cleared in the document must not resurrect.
        if let Some(map) = old.as_object_mut() {
            if palette_file.name.is_none() {
                map.remove("name");
            }
            if palette_file.columns.is_none() {
                map.remove("columns");
            }
        }
        merge_unknown_fields(&mut palette_value, &old);
    }
    let palette_json = serde_json::to_vec(&palette_value)
        .map_err(|e| PxprojError::invalid_argument(format!("palette serialization: {e}")))?;

    let mut entries: Vec<(String, Vec<u8>)> = vec![
        (MANIFEST_ENTRY.to_string(), manifest_json),
        (PALETTE_ENTRY.to_string(), palette_json),
    ];
    let mut written_groups = BTreeSet::new();
    for cel in document.cels() {
        let frame_index = frame_index_of(document, cel.frame())?;
        let (entry, image) = match cel.link_group() {
            Some(group) => {
                // One entry per group; later members reuse it.
                if !written_groups.insert(group.to_string()) {
                    continue;
                }
                let image = document
                    .cel_image(cel.layer(), cel.frame())
                    .ok_or_else(|| {
                        PxprojError::invalid_argument(format!(
                            "link group {group} image is missing"
                        ))
                    })?;
                (link_entry_name(group), image)
            }
            None => (cel_entry_name(cel.layer(), frame_index), cel.image()),
        };
        let png = encode_rgba8(image.width(), image.height(), image.data())?;
        entries.push((entry, png));
    }

    // Unknown resources captured on load are part of the project; write them
    // back unless this version now owns the same path.
    let mut names: BTreeSet<String> = BTreeSet::new();
    for (name, data) in &entries {
        validate_entry_name(name)?;
        if data.len() as u64 > MAX_ENTRY_BYTES {
            return Err(PxprojError::invalid_argument(format!(
                "zip entry {name} exceeds the {MAX_ENTRY_BYTES}-byte write limit"
            )));
        }
        if !names.insert(name.clone()) {
            return Err(PxprojError::invalid_argument(format!(
                "duplicate zip entry name {name}"
            )));
        }
    }
    for (name, data) in document.unknown_assets() {
        validate_entry_name(name)?;
        if data.len() as u64 > MAX_ENTRY_BYTES {
            return Err(PxprojError::invalid_argument(format!(
                "preserved zip entry {name} exceeds the {MAX_ENTRY_BYTES}-byte limit"
            )));
        }
        if !names.insert(name.clone()) {
            return Err(PxprojError::invalid_argument(format!(
                "preserved zip entry {name} collides with a generated entry"
            )));
        }
        entries.push((name.clone(), data.as_ref().clone()));
    }
    validate_write_budget(document, &entries)?;

    let cursor = Cursor::new(Vec::new());
    let mut writer = ZipWriter::new(cursor);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    for (name, data) in &entries {
        writer
            .start_file(name, options)
            .map_err(|e| PxprojError::io(format!("zip entry {name}: {e}")))?;
        writer
            .write_all(data)
            .map_err(|e| PxprojError::io(format!("zip entry {name}: {e}")))?;
    }
    let bytes = writer
        .finish()
        .map_err(|e| PxprojError::io(format!("zip finish: {e}")))?
        .into_inner();
    if bytes.len() as u64 > MAX_ARCHIVE_BYTES {
        return Err(PxprojError::invalid_argument(format!(
            "project container exceeds the {MAX_ARCHIVE_BYTES}-byte write limit"
        )));
    }
    Ok(bytes)
}

/// Refuse to write a project this build could not read back. This mirrors the
/// read-side entry/byte limits before any file is touched.
fn validate_write_budget(document: &Document, entries: &[(String, Vec<u8>)]) -> Result<()> {
    if entries.len() > MAX_ZIP_ENTRIES {
        return Err(PxprojError::invalid_argument(format!(
            "project has {} zip entries, over the {MAX_ZIP_ENTRIES}-entry write limit",
            entries.len()
        )));
    }
    let mut total_uncompressed = 0u64;
    let mut manifest_bytes = 0u64;
    let mut palette_bytes = 0u64;
    for (name, data) in entries {
        total_uncompressed = total_uncompressed.saturating_add(data.len() as u64);
        if name == MANIFEST_ENTRY {
            manifest_bytes = data.len() as u64;
        } else if name == PALETTE_ENTRY {
            palette_bytes = data.len() as u64;
        }
    }
    if manifest_bytes > MAX_MANIFEST_BYTES {
        return Err(PxprojError::invalid_argument(format!(
            "manifest exceeds the {MAX_MANIFEST_BYTES}-byte write limit"
        )));
    }
    if palette_bytes > MAX_PALETTE_BYTES {
        return Err(PxprojError::invalid_argument(format!(
            "palette exceeds the {MAX_PALETTE_BYTES}-byte write limit"
        )));
    }
    if total_uncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES {
        return Err(PxprojError::invalid_argument(format!(
            "project entries exceed the {MAX_TOTAL_UNCOMPRESSED_BYTES}-byte write budget"
        )));
    }

    let mut decoded = 0u64;
    let mut seen_links: BTreeSet<&str> = BTreeSet::new();
    for cel in document.cels() {
        if let Some(group) = cel.link_group() {
            if !seen_links.insert(group) {
                continue;
            }
        }
        let image = document
            .cel_image(cel.layer(), cel.frame())
            .ok_or_else(|| {
                PxprojError::invalid_argument(format!(
                    "cel {}/{} image is missing",
                    cel.layer(),
                    cel.frame()
                ))
            })?;
        decoded = decoded.saturating_add(image.data().len() as u64);
    }
    if decoded > MAX_TOTAL_DECODED_BYTES {
        return Err(PxprojError::invalid_argument(format!(
            "project decoded pixels exceed the {MAX_TOTAL_DECODED_BYTES}-byte write budget"
        )));
    }
    Ok(())
}

/// Deserialize a `.pxproj` byte buffer into a [`Document`].
pub fn from_bytes(data: &[u8]) -> Result<Document> {
    from_bytes_with_budget(data, MAX_TOTAL_DECODED_BYTES)
}

/// [`from_bytes`] with an explicit decoded-pixel budget, so tests can exercise
/// the budget without building gigabytes of cel images.
fn from_bytes_with_budget(data: &[u8], decoded_limit: u64) -> Result<Document> {
    validate_container_len(data.len() as u64)?;
    // The entry count is read from the end-of-central-directory record before
    // `ZipArchive::new`, which preallocates from that count.
    let declared = validate_entry_count(data)?;
    let mut archive = ZipArchive::new(Cursor::new(data))
        .map_err(|e| PxprojError::io(format!("unreadable zip: {e}")))?;
    validate_archive_entries(&mut archive, declared)?;

    let mut budget = ReadBudget::new(MAX_TOTAL_UNCOMPRESSED_BYTES);
    let mut decoded = DecodedBudget::new(decoded_limit);
    let manifest_bytes = budget.read(&mut archive, MANIFEST_ENTRY, MAX_MANIFEST_BYTES, || {
        PxprojError::io(format!("missing zip entry {MANIFEST_ENTRY}"))
    })?;
    // Duplicate keys are rejected before the version is read: the routing must
    // not depend on which duplicate serde_json would keep.
    let manifest_value = parse_json_strict(&manifest_bytes)?;
    let declared = declared_schema_version(&manifest_value)?;
    if declared != SCHEMA_VERSION {
        let detail = if declared > SCHEMA_VERSION {
            "newer than this build"
        } else {
            "older development schema; this build only opens the current version"
        };
        return Err(PxprojError::invalid_argument(format!(
            "unsupported schemaVersion {declared} (expected {SCHEMA_VERSION}): {detail}"
        )));
    }
    let manifest: Manifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|e| PxprojError::invalid_argument(format!("manifest JSON: {e}")))?;
    let captured_value = manifest_value;
    validate_manifest_header(&manifest)?;
    // Capture unknown fields (already known to be valid JSON) so they can be
    // restored on save. Only kept when the input has fields the typed manifest
    // dropped.
    let manifest_typed = serde_json::to_value(&manifest)
        .map_err(|e| PxprojError::invalid_argument(format!("manifest serialization: {e}")))?;
    let manifest_extras = capture_unknown_fields(&captured_value, &manifest_typed)?;

    validate_entry_name(&manifest.palette)?;
    if manifest.palette != PALETTE_ENTRY {
        return Err(PxprojError::invalid_argument(format!(
            "manifest palette entry must be {PALETTE_ENTRY}, got {}",
            manifest.palette
        )));
    }
    let palette_bytes = budget.read(&mut archive, &manifest.palette, MAX_PALETTE_BYTES, || {
        PxprojError::invalid_argument(format!("palette entry {} missing", manifest.palette))
    })?;
    let palette_file: PaletteFile = serde_json::from_slice(&palette_bytes)
        .map_err(|e| PxprojError::invalid_argument(format!("palette JSON: {e}")))?;
    let palette_value = parse_json_strict(&palette_bytes)?;
    let palette_typed = serde_json::to_value(&palette_file)
        .map_err(|e| PxprojError::invalid_argument(format!("palette serialization: {e}")))?;
    let palette_extras = capture_unknown_fields(&palette_value, &palette_typed)?;
    let colors = parse_palette_colors(&palette_file)?;
    let background = crate::manifest::parse_hex_color(&manifest.background_color)
        .map_err(PxprojError::invalid_argument)?;

    let canvas = Size2::new(manifest.canvas.width, manifest.canvas.height);
    let mut document = Document::new(canvas, manifest.name.clone()).map_err(map_core_error)?;
    document.set_loaded_background_color(background);
    document
        .set_project_id(manifest.project_id.clone())
        .map_err(map_core_error)?;
    if let Some(author) = &manifest.author {
        for (label, value) in [
            ("author.name", Some(author.name.as_str())),
            ("author.handle", author.handle.as_deref()),
            ("author.homepage", author.homepage.as_deref()),
            ("author.license", author.license.as_deref()),
            ("author.copyright", author.copyright.as_deref()),
        ] {
            if let Some(text) = value {
                if text.chars().count() > 1024 {
                    return Err(PxprojError::invalid_argument(format!(
                        "{label} is too long"
                    )));
                }
            }
        }
        let normalized = DocumentAuthor {
            name: author.name.trim().to_string(),
            handle: author
                .handle
                .clone()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            homepage: author
                .homepage
                .clone()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            license: author
                .license
                .clone()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            copyright: author
                .copyright
                .clone()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
        };
        if !normalized.name.is_empty()
            || normalized.handle.is_some()
            || normalized.homepage.is_some()
            || normalized.license.is_some()
            || normalized.copyright.is_some()
        {
            document.set_author(Some(normalized));
        }
    }

    for layer in &manifest.layers {
        if layer.color.is_some_and(|color| color > 7) {
            return Err(PxprojError::invalid_argument(format!(
                "layer {} color must be 0..=7",
                layer.id
            )));
        }
        let blend = match layer.blend.as_deref() {
            None => pixel_core::BlendMode::Normal,
            Some(value) => pixel_core::BlendMode::parse(value).ok_or_else(|| {
                PxprojError::invalid_argument(format!(
                    "layer {} has unknown blend mode {value}",
                    layer.id
                ))
            })?,
        };
        let mut built = if layer.is_group {
            Layer::new_group(layer.id.clone(), layer.name.clone())
        } else {
            Layer::new(layer.id.clone(), layer.name.clone())
        }
        .map_err(map_core_error)?
        .with_visible(layer.visible)
        .with_locked(layer.locked)
        .with_opacity(layer.opacity)
        .with_color(layer.color)
        .with_blend(blend);
        // Parent links are applied after every layer exists: the flat array may
        // list a child before its group.
        built = built.with_group(None);
        document.add_layer(built).map_err(map_core_error)?;
    }
    for layer in &manifest.layers {
        if let Some(group) = &layer.group {
            // Defer normalization until every link is set; normalizing per
            // child can reorder siblings before the rest of the links exist.
            document
                .set_layer_group_deferred(&layer.id, Some(group))
                .map_err(map_core_error)?;
        }
    }
    // Normalize group blocks on read so child rows stay next to their group.
    document.normalize_group_blocks();

    for frame in &manifest.frames {
        let frame = Frame::new(frame.id.clone())
            .map_err(map_core_error)?
            .with_duration_ms(frame.duration_ms);
        document.add_frame(frame).map_err(map_core_error)?;
    }

    for tag in &manifest.tags {
        let color =
            crate::manifest::parse_hex_color(&tag.color).map_err(PxprojError::invalid_argument)?;
        let direction = TagDirection::parse(&tag.direction).ok_or_else(|| {
            PxprojError::invalid_argument(format!(
                "tag {} has unknown direction {:?}",
                tag.id, tag.direction
            ))
        })?;
        let tag = Tag::new(
            tag.id.clone(),
            tag.name.clone(),
            tag.from.clone(),
            tag.to.clone(),
            color,
            direction,
        )
        .map_err(map_core_error)?;
        document.add_tag(tag).map_err(map_core_error)?;
    }

    // Frozen v10 canonical entry names: manifest.palette and every cel image
    // path must match the documented container layout. This keeps writer output
    // deterministic and prevents an alternate path from being preserved as an
    // unrelated unknown asset on the next save.
    let frame_positions: BTreeMap<&str, usize> = manifest
        .frames
        .iter()
        .enumerate()
        .map(|(index, frame)| (frame.id.as_str(), index))
        .collect();
    for cel in &manifest.cels {
        validate_entry_name(&cel.image)?;
        let expected = match &cel.link_group {
            Some(group) => link_entry_name(group),
            None => match frame_positions.get(cel.frame.as_str()) {
                Some(index) => cel_entry_name(&cel.layer, *index),
                None => continue,
            },
        };
        if cel.image != expected {
            return Err(PxprojError::invalid_argument(format!(
                "cel {} image path {} must be {}",
                cel.id, cel.image, expected
            )));
        }
    }

    // Linked cels share one image entry. Validate the group paths first, then
    // decode each shared image exactly once (budget charged once).
    let mut link_paths: BTreeMap<String, String> = BTreeMap::new();
    for cel in &manifest.cels {
        let Some(group) = &cel.link_group else {
            continue;
        };
        validate_entry_name(&cel.image)?;
        match link_paths.get(group) {
            Some(previous) if previous != &cel.image => {
                return Err(PxprojError::invalid_argument(format!(
                    "link group {group} must reference one image entry"
                )));
            }
            Some(_) => {}
            None => {
                link_paths.insert(group.clone(), cel.image.clone());
            }
        }
    }
    for (group, path) in &link_paths {
        let png_bytes = budget.read(&mut archive, path, MAX_ENTRY_BYTES, || {
            PxprojError::io(format!("missing zip entry {path}"))
        })?;
        let (width, height, pixels) = decode_rgba8(&png_bytes)?;
        decoded.charge(pixels.len() as u64, path)?;
        let image = Image::new(width, height, pixels).map_err(map_core_error)?;
        document
            .add_link_group(group.clone(), image)
            .map_err(map_core_error)?;
    }

    for cel in &manifest.cels {
        // The manifest names the entry, so its path is validated separately
        // from the archive-wide scan above.
        validate_entry_name(&cel.image)?;
        let cel = if let Some(group) = &cel.link_group {
            // Linked cels store only a placeholder; the group image was
            // decoded above.
            Cel::new_linked(
                cel.id.clone(),
                cel.layer.clone(),
                cel.frame.clone(),
                group.clone(),
            )
        } else {
            let png_bytes = budget.read(&mut archive, &cel.image, MAX_ENTRY_BYTES, || {
                PxprojError::io(format!("missing zip entry {}", cel.image))
            })?;
            let (width, height, pixels) = decode_rgba8(&png_bytes)?;
            // Compression ratio must not hide the retained pixel memory: charge
            // the decoded size before handing the buffer to the document.
            decoded.charge(pixels.len() as u64, &cel.image)?;
            // Cel images are free-sized: they may be smaller or larger than the
            // canvas, and `offset` places them. `add_cel` enforces the limits.
            let image = Image::new(width, height, pixels).map_err(map_core_error)?;
            Cel::new(cel.id.clone(), cel.layer.clone(), cel.frame.clone(), image)
        }
        .map_err(map_core_error)?
        .with_offset(IVec2::new(cel.offset[0], cel.offset[1]));
        document.add_cel(cel).map_err(map_core_error)?;
    }

    document
        .set_palette(
            Palette::with_meta(colors, palette_file.name.clone(), palette_file.columns)
                .map_err(map_core_error)?,
        )
        .map_err(map_core_error)?;
    // Every id in the loaded manifest stays reserved, so deleting an entity
    // and adding a new one cannot reuse its id and inherit its unknown fields.
    for layer in &manifest.layers {
        document.reserve_id(layer.id.clone());
    }
    for frame in &manifest.frames {
        document.reserve_id(frame.id.clone());
    }
    for cel in &manifest.cels {
        document.reserve_id(cel.id.clone());
    }
    for tag in &manifest.tags {
        document.reserve_id(tag.id.clone());
    }
    document.set_format_extras(manifest_extras);
    document.set_palette_extras(palette_extras);

    // Preserve unrecognized ZIP resources (meta/, thumbnails/, plugin assets).
    // Known manifest/palette/cel entries are regenerated by this version; all
    // other safe entries are carried byte-for-byte so a save cannot silently
    // delete data it does not understand.
    let mut known_entries: BTreeSet<String> = BTreeSet::new();
    known_entries.insert(MANIFEST_ENTRY.to_string());
    known_entries.insert(PALETTE_ENTRY.to_string());
    for cel in &manifest.cels {
        known_entries.insert(cel.image.clone());
    }
    let mut unknown_assets: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    for index in 0..archive.len() {
        let name = {
            let entry = archive
                .by_index(index)
                .map_err(|e| PxprojError::io(format!("unreadable zip entry #{index}: {e}")))?;
            entry.name().to_string()
        };
        if name.ends_with('/') || known_entries.contains(&name) {
            continue;
        }
        validate_entry_name(&name)?;
        let data = budget.read(&mut archive, &name, MAX_ENTRY_BYTES, || {
            PxprojError::io(format!("missing zip entry {name}"))
        })?;
        unknown_assets.insert(name, data);
    }
    document.set_unknown_assets(unknown_assets);

    Ok(document)
}

/// Save a document to `path`, atomically replacing any existing file.
pub fn save(document: &Document, path: &Path) -> Result<()> {
    let bytes = to_bytes(document)?;
    write_atomic(path, &bytes)
}

/// Open a `.pxproj` file from `path`.
pub fn open(path: &Path) -> Result<Document> {
    let file = fs::File::open(path)
        .map_err(|e| PxprojError::io(format!("open {}: {e}", path.display())))?;
    // Read at most one byte past the cap so the container limit holds even if
    // the file grows between being opened and being read.
    let mut data = Vec::new();
    file.take(MAX_ARCHIVE_BYTES + 1)
        .read_to_end(&mut data)
        .map_err(|e| PxprojError::io(format!("read {}: {e}", path.display())))?;
    validate_container_len(data.len() as u64)?;
    from_bytes(&data)
}

fn build_manifest(document: &Document) -> Result<Manifest> {
    let cels = document
        .cels()
        .iter()
        .map(|cel| {
            let frame_index = frame_index_of(document, cel.frame())?;
            Ok(CelEntry {
                id: cel.id().clone(),
                layer: cel.layer().clone(),
                frame: cel.frame().clone(),
                offset: [cel.offset().x, cel.offset().y],
                image: match cel.link_group() {
                    Some(group) => link_entry_name(group),
                    None => cel_entry_name(cel.layer(), frame_index),
                },
                link_group: cel.link_group().map(str::to_string),
            })
        })
        .collect::<Result<Vec<_>>>()?;

    Ok(Manifest {
        schema_version: crate::manifest::SCHEMA_VERSION,
        name: document.name().to_string(),
        canvas: Canvas {
            width: document.canvas().width,
            height: document.canvas().height,
        },
        background_color: crate::manifest::color_to_hex(document.background_color()),
        color_mode: crate::manifest::COLOR_MODE_RGBA8.to_string(),
        layers: document
            .layers()
            .iter()
            .map(|l| LayerEntry {
                id: l.id().clone(),
                name: l.name().to_string(),
                visible: l.visible(),
                locked: l.locked(),
                opacity: l.opacity(),
                group: l.group().cloned(),
                is_group: l.is_group(),
                color: l.color(),
                blend: (l.blend() != pixel_core::BlendMode::Normal)
                    .then(|| l.blend().as_str().to_string()),
            })
            .collect(),
        frames: document
            .frames()
            .iter()
            .map(|f| FrameEntry {
                id: f.id().clone(),
                duration_ms: f.duration_ms(),
            })
            .collect(),
        tags: document
            .tags()
            .iter()
            .map(|tag| TagEntry {
                id: tag.id().to_string(),
                name: tag.name().to_string(),
                from: tag.from().clone(),
                to: tag.to().clone(),
                color: crate::manifest::color_to_hex(tag.color()),
                direction: tag.direction().as_str().to_string(),
            })
            .collect(),
        cels,
        palette: PALETTE_ENTRY.to_string(),
        project_id: document.project_id().map(str::to_string),
        author: document
            .author()
            .map(|author| crate::manifest::AuthorEntry {
                name: author.name.clone(),
                handle: author.handle.clone(),
                homepage: author.homepage.clone(),
                license: author.license.clone(),
                copyright: author.copyright.clone(),
            }),
    })
}

fn frame_index_of(document: &Document, frame_id: &str) -> Result<usize> {
    document
        .frames()
        .iter()
        .position(|f| f.id() == frame_id)
        .ok_or_else(|| {
            PxprojError::invalid_argument(format!("cel references unknown frame {frame_id}"))
        })
}

fn cel_entry_name(layer_id: &str, frame_index: usize) -> String {
    format!("{CELS_DIR}/{layer_id}_{frame_index}.png")
}

/// One shared image entry per link group (all members reference this path).
fn link_entry_name(group: &str) -> String {
    format!("{CELS_DIR}/links/{group}.png")
}

/// Serialize the fields the typed structure dropped, or `None` when it has
/// none (so ordinary files do not hold a duplicate copy).
fn capture_unknown_fields(
    value: &serde_json::Value,
    typed_value: &serde_json::Value,
) -> Result<Option<String>> {
    if value == typed_value {
        return Ok(None);
    }
    Ok(Some(serde_json::to_string(value).map_err(|e| {
        PxprojError::invalid_argument(format!("file JSON serialization: {e}"))
    })?))
}

/// Copy fields the current manifest schema does not know from `old` (the JSON
/// captured on load) into `new` (rebuilt from the document).
///
/// Objects merge by key and only insert keys `new` lacks, so known fields are
/// always taken from the document. Arrays of objects merge by `id`: an entry
/// that no longer exists (deleted layer/cel) takes its unknown fields with it,
/// and a new entry starts fresh. Ids from a loaded manifest stay reserved in
/// the document, so a new entity never inherits a deleted one's fields.
/// Other values (strings, numbers, arrays without `id`) are left untouched.
fn strip_known_optional_fields(value: &mut serde_json::Value) {
    let Some(map) = value.as_object_mut() else {
        return;
    };
    // Identity/optional layer attributes are serialized only when set.
    map.remove("projectId");
    if let Some(author) = map
        .get_mut("author")
        .and_then(serde_json::Value::as_object_mut)
    {
        for key in ["name", "handle", "homepage", "license", "copyright"] {
            author.remove(key);
        }
        if author.is_empty() {
            map.remove("author");
        }
    }
    if let Some(layers) = map
        .get_mut("layers")
        .and_then(serde_json::Value::as_array_mut)
    {
        for layer in layers {
            let Some(layer) = layer.as_object_mut() else {
                continue;
            };
            layer.remove("color");
            layer.remove("blend");
        }
    }
}

fn merge_unknown_fields(new: &mut serde_json::Value, old: &serde_json::Value) {
    match (new, old) {
        (serde_json::Value::Object(new_map), serde_json::Value::Object(old_map)) => {
            for (key, old_value) in old_map {
                match new_map.get_mut(key) {
                    Some(new_value) => merge_unknown_fields(new_value, old_value),
                    None => {
                        new_map.insert(key.clone(), old_value.clone());
                    }
                }
            }
        }
        (serde_json::Value::Array(new_items), serde_json::Value::Array(old_items)) => {
            for old_item in old_items {
                let Some(id) = old_item.get("id").and_then(serde_json::Value::as_str) else {
                    continue;
                };
                let new_item = new_items
                    .iter_mut()
                    .find(|item| item.get("id").and_then(serde_json::Value::as_str) == Some(id));
                if let Some(new_item) = new_item {
                    merge_unknown_fields(new_item, old_item);
                }
            }
        }
        _ => {}
    }
}

fn parse_palette_colors(palette: &PaletteFile) -> Result<Vec<Color>> {
    palette
        .colors
        .iter()
        .map(|s| crate::manifest::parse_hex_color(s).map_err(PxprojError::invalid_argument))
        .collect()
}

fn map_core_error(e: pixel_core::Error) -> PxprojError {
    PxprojError::invalid_argument(format!("{e}"))
}

/// Enforce the container-size cap before the bytes are read into memory.
fn validate_container_len(len: u64) -> Result<()> {
    if len > MAX_ARCHIVE_BYTES {
        return Err(PxprojError::invalid_argument(format!(
            "project container is {len} bytes, over the {MAX_ARCHIVE_BYTES}-byte limit"
        )));
    }
    Ok(())
}

/// Enforce the entry-count limit before `ZipArchive::new`, which preallocates
/// from the declared count, and return that declared count (if readable) for
/// the post-parse duplicate-name check.
fn validate_entry_count(data: &[u8]) -> Result<Option<u64>> {
    reject_zip64_containers(data)?;
    let declared = declared_entry_count(data);
    if let Some(count) = declared {
        if count > MAX_ZIP_ENTRIES as u64 {
            return Err(PxprojError::invalid_argument(format!(
                "project declares {count} zip entries, over the {MAX_ZIP_ENTRIES}-entry limit"
            )));
        }
    }
    Ok(declared)
}

/// Entry count declared by the end-of-central-directory record whose comment
/// runs to the end of the buffer.
///
/// That is the layout this crate writes (no archive comment); a trailing
/// comment is also handled when its length is consistent. The search window
/// covers every record the `zip` crate can accept, because a comment length is
/// a `u16`.
fn declared_entry_count(data: &[u8]) -> Option<u64> {
    const EOCD_SIG: [u8; 4] = *b"PK\x05\x06";
    const MAX_EOCD_SEARCH: usize = 22 + 0xFFFF;

    if data.len() < 22 {
        return None;
    }
    let search_start = data.len().saturating_sub(MAX_EOCD_SEARCH);
    let mut pos = data.len() - 22;
    loop {
        if data[pos..pos + 4] == EOCD_SIG {
            let comment_len = u16::from_le_bytes([data[pos + 20], data[pos + 21]]) as usize;
            if pos + 22 + comment_len == data.len() {
                return Some(u16::from_le_bytes([data[pos + 10], data[pos + 11]]) as u64);
            }
        }
        if pos == search_start {
            return None;
        }
        pos -= 1;
    }
}

/// Refuse ZIP64 containers.
///
/// A ZIP64 end record is the only way to declare an unbounded entry count, and
/// `ZipArchive::new` preallocates from that count while walking end-record
/// candidates, before any limit can run. The crate's locator handling scans
/// forward from the declared offset, so the record's position cannot be
/// checked reliably; rejecting the container is the simple, complete fix.
///
/// This implementation never writes ZIP64 (≤2048 cels, <4 GiB, ≤4096
/// entries) and the read limits admit no archive that would need it.
///
/// Detection requires an end record with a ZIP64 sentinel field (`0xFFFF`
/// entry count or `0xFFFFFFFF` central-directory offset) and the ZIP64 locator
/// magic 20 bytes before it — exactly the pair the crate needs to enter its
/// ZIP64 path. Only the tail window is scanned: an accepted end record cannot
/// be farther from the end than its `u16` comment length allows.
fn reject_zip64_containers(data: &[u8]) -> Result<()> {
    const EOCD_SIG: [u8; 4] = *b"PK\x05\x06";
    const LOCATOR_SIG: [u8; 4] = *b"PK\x06\x07";
    const MAX_EOCD_SEARCH: usize = 22 + 0xFFFF;

    let mut at = data.len().saturating_sub(MAX_EOCD_SEARCH);
    while at + 4 <= data.len() {
        if data[at] == EOCD_SIG[0] && data[at..at + 4] == EOCD_SIG {
            if let Some(record) = data.get(at..at.saturating_add(22)) {
                let count = u16::from_le_bytes([record[10], record[11]]);
                let offset = u32::from_le_bytes([record[16], record[17], record[18], record[19]]);
                let sentinel = count == u16::MAX || offset == u32::MAX;
                let locator = at
                    .checked_sub(20)
                    .and_then(|loc| data.get(loc..loc.checked_add(4)?))
                    .is_some_and(|sig| sig == LOCATOR_SIG.as_slice());
                if sentinel && locator {
                    return Err(PxprojError::invalid_argument(
                        "ZIP64 project containers are not supported",
                    ));
                }
            }
        }
        at += 1;
    }
    Ok(())
}

/// Reject an archive whose parsed (unique-name) entry count is over the limit,
/// whose names are duplicated, or that contains any unsafe entry name.
///
/// Runs before any entry is decompressed. `declared` is the pre-parse count
/// from [`validate_entry_count`]; a mismatch means duplicate entry names, which
/// this implementation never writes.
fn validate_archive_entries<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    declared: Option<u64>,
) -> Result<()> {
    let len = archive.len();
    if len > MAX_ZIP_ENTRIES {
        return Err(PxprojError::invalid_argument(format!(
            "project has {len} zip entries, over the {MAX_ZIP_ENTRIES}-entry limit"
        )));
    }
    if let Some(declared) = declared {
        if declared != len as u64 {
            return Err(PxprojError::invalid_argument(format!(
                "project declares {declared} zip entries but has {len} unique names \
                 (duplicate entry names)"
            )));
        }
    }
    for index in 0..len {
        let entry = archive
            .by_index(index)
            .map_err(|e| PxprojError::io(format!("unreadable zip entry #{index}: {e}")))?;
        validate_entry_name(entry.name())?;
    }
    Ok(())
}

/// Accept only canonical relative entry names.
///
/// Rejects absolute paths (leading `/`), Windows separators and drive/scheme
/// prefixes (`\`, `:`), control characters, over-long names, and any `.`/`..`
/// or empty path segment. A trailing `/` (directory entry) is allowed.
fn validate_entry_name(name: &str) -> Result<()> {
    if name.is_empty() {
        return Err(PxprojError::invalid_argument("zip entry name is empty"));
    }
    if name.len() > MAX_ENTRY_NAME_BYTES {
        return Err(PxprojError::invalid_argument(format!(
            "zip entry name is {} bytes, over the {MAX_ENTRY_NAME_BYTES}-byte limit",
            name.len()
        )));
    }
    if name.starts_with('/') || name.starts_with('\\') {
        return Err(PxprojError::invalid_argument(format!(
            "zip entry name {name:?} is absolute"
        )));
    }
    if name.contains('\\') {
        return Err(PxprojError::invalid_argument(format!(
            "zip entry name {name:?} contains a backslash"
        )));
    }
    if name.contains(':') {
        return Err(PxprojError::invalid_argument(format!(
            "zip entry name {name:?} contains ':' (drive or scheme prefix)"
        )));
    }
    if name.chars().any(char::is_control) {
        return Err(PxprojError::invalid_argument(format!(
            "zip entry name {name:?} contains a control character"
        )));
    }
    let body = name.strip_suffix('/').unwrap_or(name);
    for segment in body.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(PxprojError::invalid_argument(format!(
                "zip entry name {name:?} contains an unsafe path segment"
            )));
        }
    }
    Ok(())
}

/// Tracks how much decompressed data a single [`from_bytes`] call has read.
///
/// Per-entry limits are passed by the caller (they differ for manifest,
/// palette, and cel PNGs); the total budget is shared across all entries.
struct ReadBudget {
    total_limit: u64,
    used: u64,
}

impl ReadBudget {
    fn new(total_limit: u64) -> Self {
        Self {
            total_limit,
            used: 0,
        }
    }

    /// Read entry `name` into memory, refusing to exceed `per_entry_limit` or
    /// the remaining total budget.
    ///
    /// The size declared in the ZIP central directory is checked first so an
    /// oversized entry is refused before decompression. The reader is then
    /// wrapped in `take` so a lying header still cannot allocate past the cap.
    /// `missing` builds the error for an absent entry.
    fn read<R: Read + Seek>(
        &mut self,
        archive: &mut ZipArchive<R>,
        name: &str,
        per_entry_limit: u64,
        missing: impl FnOnce() -> PxprojError,
    ) -> Result<Vec<u8>> {
        let mut file = match archive.by_name(name) {
            Ok(file) => file,
            Err(zip::result::ZipError::FileNotFound) => return Err(missing()),
            Err(e) => {
                return Err(PxprojError::io(format!("read zip entry {name}: {e}")));
            }
        };

        let declared = file.size();
        if declared > per_entry_limit {
            return Err(PxprojError::invalid_argument(format!(
                "zip entry {name} declares {declared} bytes, over the {per_entry_limit}-byte limit"
            )));
        }
        let compressed = file.compressed_size();
        if compressed > MAX_ENTRY_COMPRESSED_BYTES {
            return Err(PxprojError::invalid_argument(format!(
                "zip entry {name} compresses to {compressed} bytes, over the \
                 {MAX_ENTRY_COMPRESSED_BYTES}-byte limit"
            )));
        }
        let remaining = self.total_limit.saturating_sub(self.used);
        if declared > remaining {
            return Err(PxprojError::invalid_argument(format!(
                "project exceeds the {}-byte decompressed budget at entry {name}",
                self.total_limit
            )));
        }

        let cap = per_entry_limit.min(remaining);
        let mut data = Vec::new();
        let read = file
            .by_ref()
            .take(cap + 1)
            .read_to_end(&mut data)
            .map_err(|e| PxprojError::io(format!("read zip entry {name}: {e}")))?;
        if read as u64 > cap {
            return Err(PxprojError::invalid_argument(format!(
                "zip entry {name} produced more than its {cap}-byte read budget"
            )));
        }
        self.used += read as u64;
        Ok(data)
    }
}

/// Tracks decoded pixel bytes retained across all cels of one document.
///
/// A byte budget on ZIP entries is not enough: solid-colour images compress to
/// a few KiB but decode to their full RGBA size, so the retained `Image`s must
/// be charged separately.
struct DecodedBudget {
    limit: u64,
    used: u64,
}

impl DecodedBudget {
    fn new(limit: u64) -> Self {
        Self { limit, used: 0 }
    }

    /// Account `bytes` for `entry`; rejects once the document total exceeds
    /// the budget.
    fn charge(&mut self, bytes: u64, entry: &str) -> Result<()> {
        self.used = self.used.saturating_add(bytes);
        if self.used > self.limit {
            return Err(PxprojError::invalid_argument(format!(
                "project decodes to more than the {}-byte pixel budget at entry {entry}",
                self.limit
            )));
        }
        Ok(())
    }
}

/// Write `bytes` to a uniquely named temporary file next to `path`, flush it
/// to disk, then rename it over `path`.
///
/// - The temp name includes the process id and a process-wide counter and is
///   created exclusively, so concurrent saves (same process or another) never
///   share a file. A crash can leave such a temp file behind; it is never read
///   and is safe to delete.
/// - `sync_all` runs before the rename, so the new content is durable once the
///   rename returns.
/// - On Unix the existing target's permissions are copied to the temp file and
///   the parent directory is synced (best effort).
/// - On any failure the temporary file is removed and `path` is left
///   untouched.
/// - Debug native builds honour `PIXEL_IO_TEST_ABORT_AFTER=<bytes>`: the
///   process exits after writing that prefix of the temp file, so the kill
///   test can hit the mid-write window deterministically. Release and wasm
///   builds compile it out.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    };
    let file_name = path
        .file_name()
        .ok_or_else(|| PxprojError::io(format!("path {} has no file name", path.display())))?;

    let (tmp, mut file) = create_temp(&parent, &file_name.to_string_lossy())?;
    // Copy the target's permissions before writing so the following `sync_all`
    // also makes the mode durable (unix; no-op elsewhere).
    copy_target_permissions(path, &tmp);

    // Test-only fault injection (debug native builds). Exiting here models a
    // process killed between create_temp and rename: the target is still the
    // previous project and a partial temp file is left behind.
    #[cfg(all(debug_assertions, not(target_arch = "wasm32")))]
    if let Some(limit) = injected_abort_after() {
        let partial = &bytes[..limit.min(bytes.len())];
        if let Err(e) = file.write_all(partial) {
            let _ = fs::remove_file(&tmp);
            return Err(PxprojError::io(format!(
                "write temp {}: {e}",
                tmp.display()
            )));
        }
        std::process::exit(99);
    }

    let write_result = file.write_all(bytes).and_then(|()| file.sync_all());
    // Insurance for platforms/policies that refuse to replace an open file;
    // current std opens the temp with delete sharing on Windows, so this is
    // about portability rather than a known failure.
    drop(file);
    if let Err(e) = write_result {
        let _ = fs::remove_file(&tmp);
        return Err(PxprojError::io(format!(
            "write temp {}: {e}",
            tmp.display()
        )));
    }

    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(PxprojError::io(format!("replace {}: {e}", path.display())));
    }

    sync_parent_dir(&parent);
    Ok(())
}

/// Test hook for the mid-write kill test. Only compiled into debug native
/// builds (not wasm); an unset or malformed value disables it.
#[cfg(all(debug_assertions, not(target_arch = "wasm32")))]
fn injected_abort_after() -> Option<usize> {
    std::env::var("PIXEL_IO_TEST_ABORT_AFTER")
        .ok()?
        .parse()
        .ok()
}

/// Create and open a uniquely named temporary file in `parent`.
fn create_temp(parent: &Path, file_name: &str) -> Result<(PathBuf, fs::File)> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);

    let base = temp_base(file_name);
    let mut last_error = None;
    for _ in 0..16 {
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(".{base}.{}.{}.tmp", process_tag(), n));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => return Ok((candidate, file)),
            // Extremely unlikely (name collision); try the next counter.
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => last_error = Some(e),
            Err(e) => {
                return Err(PxprojError::io(format!(
                    "create temp {}: {e}",
                    candidate.display()
                )));
            }
        }
    }
    Err(PxprojError::io(match last_error {
        Some(e) => format!("could not create a unique temp file for {file_name}: {e}"),
        None => format!("could not create a unique temp file for {file_name}"),
    }))
}

/// Keep the temp name short enough to stay within a file-name length limit
/// even when the target itself is near it. Uniqueness comes from the counter,
/// not the base.
fn temp_base(file_name: &str) -> &str {
    const MAX: usize = 120;
    if file_name.len() <= MAX {
        return file_name;
    }
    let mut end = MAX;
    while !file_name.is_char_boundary(end) {
        end -= 1;
    }
    &file_name[..end]
}

/// Give the temp file the existing target's permission bits so an atomic
/// replace does not widen access. Only the low 9 bits are copied, so setuid /
/// setgid / sticky bits are not carried onto a rewritten file. Windows: the
/// temp inherits the directory's ACLs; a custom per-file ACL is not preserved
/// (recorded in `docs/LIMITS.md`).
#[cfg(unix)]
fn copy_target_permissions(target: &Path, tmp: &Path) {
    use std::os::unix::fs::PermissionsExt;

    if let Ok(metadata) = fs::metadata(target) {
        let mode = metadata.permissions().mode() & 0o777;
        let _ = fs::set_permissions(tmp, fs::Permissions::from_mode(mode));
    }
}

/// See [`copy_target_permissions`].
#[cfg(not(unix))]
fn copy_target_permissions(_target: &Path, _tmp: &Path) {}

/// Distinguishes processes. WebAssembly has no processes, so it is constant.
#[cfg(not(target_arch = "wasm32"))]
fn process_tag() -> u32 {
    std::process::id()
}

/// See [`process_tag`].
#[cfg(target_arch = "wasm32")]
fn process_tag() -> u32 {
    0
}

/// Best-effort directory sync on Unix so the rename itself is durable. Errors
/// are ignored: the data is already fsynced, and some filesystems/containers
/// do not allow opening or syncing a directory.
#[cfg(unix)]
fn sync_parent_dir(parent: &Path) {
    if let Ok(dir) = fs::File::open(parent) {
        let _ = dir.sync_all();
    }
}

/// Windows has no directory fsync; the rename is a replace operation.
#[cfg(not(unix))]
fn sync_parent_dir(_parent: &Path) {}

// Unit tests for the read-side limits; the end-to-end malformed samples live
// in `tests/project.rs`.
#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    fn zip_of(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, data) in entries {
            writer.start_file(*name, options).unwrap();
            writer.write_all(data).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    #[test]
    fn entry_name_rules() {
        for ok in ["manifest.json", "palette.json", "cels/L1_0.png", "thumb/"] {
            assert!(validate_entry_name(ok).is_ok(), "{ok:?} should be accepted");
        }
        for bad in [
            "",
            "/etc/passwd",
            "\\evil",
            "cels\\L1_0.png",
            "C:evil.png",
            "../evil",
            "cels/../../evil",
            "cels/./x.png",
            "./manifest.json",
            "cels//x.png",
            "a//",
        ] {
            assert!(
                matches!(
                    validate_entry_name(bad),
                    Err(PxprojError::InvalidArgument(_))
                ),
                "{bad:?} should be rejected"
            );
        }
        let long = "x".repeat(MAX_ENTRY_NAME_BYTES + 1);
        assert!(matches!(
            validate_entry_name(&long),
            Err(PxprojError::InvalidArgument(_))
        ));
    }

    #[test]
    fn total_read_budget_is_enforced_across_entries() {
        let bytes = zip_of(&[("a.bin", b"01234567"), ("b.bin", b"01234567")]);
        let mut archive = ZipArchive::new(Cursor::new(bytes)).unwrap();
        let mut budget = ReadBudget::new(10);
        let missing = || PxprojError::io("missing");

        let first = budget.read(&mut archive, "a.bin", 64, missing).unwrap();
        assert_eq!(&first[..], &b"01234567"[..]);
        // 8 bytes used, 2 left: the next 8-byte entry exceeds the total budget.
        assert!(matches!(
            budget.read(&mut archive, "b.bin", 64, missing),
            Err(PxprojError::InvalidArgument(_))
        ));
    }

    #[test]
    fn per_entry_read_limit_is_enforced() {
        let bytes = zip_of(&[("a.bin", b"01234567")]);
        let mut archive = ZipArchive::new(Cursor::new(bytes)).unwrap();
        let mut budget = ReadBudget::new(1024);
        assert!(matches!(
            budget.read(&mut archive, "a.bin", 7, || PxprojError::io("missing")),
            Err(PxprojError::InvalidArgument(_))
        ));
    }

    /// Rewrite the uncompressed-size field of the first central-directory
    /// record, simulating a ZIP that understates an entry's size.
    fn understate_uncompressed_size(bytes: &mut [u8], declared: u32) {
        let signature = [0x50, 0x4b, 0x01, 0x02];
        let at = bytes
            .windows(signature.len())
            .position(|window| window == signature)
            .expect("central directory record");
        bytes[at + 24..at + 28].copy_from_slice(&declared.to_le_bytes());
        // Keep the local header consistent; the reader uses the central value
        // for `size` and would otherwise see a mismatched header.
        let local = [0x50, 0x4b, 0x03, 0x04];
        let at = bytes
            .windows(local.len())
            .position(|window| window == local)
            .expect("local file header");
        bytes[at + 22..at + 26].copy_from_slice(&declared.to_le_bytes());
    }

    #[test]
    fn lying_uncompressed_size_cannot_exceed_the_read_cap() {
        let mut bytes = zip_of(&[("a.bin", b"0123456789abcdef")]);
        understate_uncompressed_size(&mut bytes, 4);
        let mut archive = ZipArchive::new(Cursor::new(bytes)).unwrap();
        let mut budget = ReadBudget::new(1024);
        // The declared size passes the header check, but the reader is still
        // capped at 8 bytes, so the extra decompressed data is refused.
        assert!(matches!(
            budget.read(&mut archive, "a.bin", 8, || PxprojError::io("missing")),
            Err(PxprojError::InvalidArgument(_))
        ));
    }

    #[test]
    fn container_len_limit_is_enforced() {
        assert!(validate_container_len(MAX_ARCHIVE_BYTES).is_ok());
        assert!(matches!(
            validate_container_len(MAX_ARCHIVE_BYTES + 1),
            Err(PxprojError::InvalidArgument(_))
        ));
    }

    fn plain_eocd(total: u16) -> Vec<u8> {
        let mut bytes = vec![0u8; 22];
        bytes[..4].copy_from_slice(b"PK\x05\x06");
        bytes[10..12].copy_from_slice(&total.to_le_bytes());
        bytes
    }

    #[test]
    fn declared_count_reads_plain_eocd() {
        assert_eq!(declared_entry_count(&plain_eocd(7)), Some(7));
    }

    #[test]
    fn zip64_container_is_rejected() {
        // Sentinel end record plus the locator the crate requires to enter its
        // ZIP64 path.
        let mut locator = vec![0u8; 20];
        locator[..4].copy_from_slice(b"PK\x06\x07");
        let mut bytes = locator;
        bytes.extend_from_slice(&plain_eocd(0xFFFF));

        assert!(matches!(
            validate_entry_count(&bytes),
            Err(PxprojError::InvalidArgument(_))
        ));
    }

    #[test]
    fn zip64_record_away_from_declared_offset_is_still_rejected() {
        // The crate scans forward from the locator's declared offset, so the
        // record does not have to sit at offset 0. Detection must not depend
        // on the record's position.
        let mut bytes = vec![0u8; 16];
        let mut record = vec![0u8; 56];
        record[..4].copy_from_slice(b"PK\x06\x06");
        record[4..12].copy_from_slice(&44u64.to_le_bytes());
        record[32..40].copy_from_slice(&5_000_000u64.to_le_bytes());
        bytes.extend_from_slice(&record);
        let mut locator = vec![0u8; 20];
        locator[..4].copy_from_slice(b"PK\x06\x07");
        locator[8..16].copy_from_slice(&0u64.to_le_bytes());
        bytes.extend_from_slice(&locator);
        bytes.extend_from_slice(&plain_eocd(0xFFFF));

        assert!(matches!(
            validate_entry_count(&bytes),
            Err(PxprojError::InvalidArgument(_))
        ));
    }

    #[test]
    fn zip64_sentinel_without_locator_falls_back_to_u16_count() {
        // Without a locator the crate uses the u16 count, which is over the
        // limit and rejected by the declared-count check.
        assert_eq!(declared_entry_count(&plain_eocd(0xFFFF)), Some(0xFFFF));
        assert!(matches!(
            validate_entry_count(&plain_eocd(0xFFFF)),
            Err(PxprojError::InvalidArgument(_))
        ));
    }

    #[test]
    fn decoded_budget_is_charged() {
        let mut budget = DecodedBudget::new(10);
        assert!(budget.charge(6, "a").is_ok());
        assert!(matches!(
            budget.charge(6, "b"),
            Err(PxprojError::InvalidArgument(_))
        ));
    }

    #[test]
    fn decoded_budget_is_enforced_through_from_bytes() {
        let png = crate::png::encode_rgba8(4, 4, &[0u8; 64]).unwrap();
        let manifest = r#"{"schemaVersion":10,"name":"hero","canvas":{"width":4,"height":4},"colorMode":"rgba8","layers":[{"id":"L1","name":"BG","visible":true,"locked":false,"opacity":255}],"frames":[{"id":"F0","durationMs":100}],"cels":[{"id":"C0","layer":"L1","frame":"F0","offset":[0,0],"image":"cels/L1_0.png"}],"palette":"palette.json"}"#;
        let palette = r##"{"colors":["#00000000"]}"##;
        let bytes = zip_of(&[
            (MANIFEST_ENTRY, manifest.as_bytes()),
            (PALETTE_ENTRY, palette.as_bytes()),
            ("cels/L1_0.png", &png),
        ]);

        // 4×4 RGBA decodes to 64 bytes; a 32-byte budget must reject it while
        // an exact-budget project still opens.
        assert!(matches!(
            from_bytes_with_budget(&bytes, 32),
            Err(PxprojError::InvalidArgument(_))
        ));
        assert!(from_bytes_with_budget(&bytes, 64).is_ok());
    }

    #[test]
    fn temp_base_is_short_and_on_a_char_boundary() {
        assert_eq!(temp_base("hero.pxproj"), "hero.pxproj");

        // 119 ASCII bytes plus a 2-byte char straddling byte 120.
        let straddling = format!("{}é", "a".repeat(119));
        let base = temp_base(&straddling);
        assert!(base.len() <= 120);
        assert!(base.is_char_boundary(base.len()));
        assert_eq!(base.len(), 119);
    }

    #[test]
    fn merge_unknown_fields_only_adds_missing_keys() {
        let mut new = serde_json::json!({
            "name": "new",
            "canvas": {"width": 4},
            "layers": [{"id": "L1", "name": "renamed"}]
        });
        let old = serde_json::json!({
            "name": "old",
            "canvas": {"width": 9, "futureCanvas": true},
            "layers": [
                {"id": "L1", "name": "old", "futureLayer": 1},
                {"id": "L2", "futureOnly": 2}
            ]
        });

        merge_unknown_fields(&mut new, &old);

        assert_eq!(new["name"], serde_json::json!("new"));
        assert_eq!(new["canvas"]["width"], serde_json::json!(4));
        assert_eq!(new["canvas"]["futureCanvas"], serde_json::json!(true));
        assert_eq!(new["layers"][0]["name"], serde_json::json!("renamed"));
        assert_eq!(new["layers"][0]["futureLayer"], serde_json::json!(1));
        // A deleted entry's unknown fields do not come back.
        assert_eq!(new["layers"].as_array().map(Vec::len), Some(1));
    }
}
