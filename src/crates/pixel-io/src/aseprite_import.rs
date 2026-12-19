//! Map a parsed `.aseprite` file onto a [`Document`] plus a deterministic
//! [`ImportLossReport`] (ADR-068).
//!
//! The mapping is read-only and deterministic: the same bytes and document
//! name always produce the same [`Document`] hash and the same report. Every
//! unsupported or transformed feature is recorded in the report instead of
//! being dropped silently. Resource limits are enforced by the parser and by
//! `pixel-core` constructors; nothing here trusts unchecked input.

use std::collections::{BTreeMap, BTreeSet};

use pixel_core::blend::BlendMode;
use pixel_core::color::Color;
use pixel_core::document::{
    Cel, Document, Frame, Layer, Tag, TagDirection, DEFAULT_FRAME_DURATION_MS,
    MAX_FRAME_DURATION_MS,
};
use pixel_core::geom::{IVec2, Size2};
use pixel_core::image::Image;
use pixel_core::palette::Palette;
use serde::{Deserialize, Serialize};

use crate::aseprite::{
    AsepriteCelData, AsepriteChunk, AsepriteDepth, AsepriteError, AsepriteFile, AsepriteLayer,
    AsepriteTag,
};

/// Severity of one loss-report item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImportLossSeverity {
    /// Informational conversion that preserves appearance.
    Info,
    /// Data or semantics that could not be represented and were dropped or mapped.
    Warning,
}

/// One aggregated loss-report item, keyed by `code`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImportLossItem {
    /// Stable machine-readable code (ADR-068).
    pub code: String,
    /// `info` or `warning`.
    pub severity: ImportLossSeverity,
    /// Human-readable explanation.
    pub message: String,
    /// Number of occurrences; omitted when the event happened once.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<usize>,
}

/// Deterministic loss report produced by an `.aseprite` import.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImportLossReport {
    /// Always `"aseprite"`.
    #[serde(rename = "sourceFormat")]
    pub source_format: String,
    /// Items sorted by `code` and aggregated by `code`.
    pub items: Vec<ImportLossItem>,
}

impl ImportLossReport {
    /// Loss codes in sorted report order (convenience for callers and tests).
    pub fn codes(&self) -> Vec<&str> {
        self.items.iter().map(|item| item.code.as_str()).collect()
    }
}

/// Result of importing an `.aseprite` file: the editable document and its report.
#[derive(Debug, Clone)]
pub struct AsepriteImport {
    /// Mapped RGBA8 document (schema v10 is unchanged; no writing back).
    pub document: Document,
    /// Deterministic loss report for everything the mapping transformed/dropped.
    pub report: ImportLossReport,
}

/// Parse and map `.aseprite` bytes to a document plus loss report.
pub fn import_aseprite(bytes: &[u8], name: &str) -> Result<AsepriteImport, AsepriteError> {
    let file = crate::aseprite::parse(bytes)?;
    aseprite_to_document(&file, name)
}

/// Map an already parsed `.aseprite` file to a document plus loss report.
pub fn aseprite_to_document(
    file: &AsepriteFile,
    name: &str,
) -> Result<AsepriteImport, AsepriteError> {
    let mut loss = LossCollector::default();
    let header = &file.header;

    let canvas = Size2::new(u32::from(header.width), u32::from(header.height));
    let mut document =
        Document::new_with_background(canvas, name, Color::TRANSPARENT).map_err(core_error)?;

    for (index, frame) in file.frames.iter().enumerate() {
        let duration = map_frame_duration(frame.duration_ms, header.speed_ms, &mut loss);
        let doc_frame = Frame::new(format!("F{index}"))
            .map_err(core_error)?
            .with_duration_ms(duration);
        document.add_frame(doc_frame).map_err(core_error)?;
    }

    let palette = extract_palette(file, &mut loss);
    if !palette.doc_colors.is_empty() {
        let doc_palette = Palette::new(palette.doc_colors.clone()).map_err(core_error)?;
        document.set_palette(doc_palette).map_err(core_error)?;
    }

    let layers = map_layers(&mut document, file, header.flags, &mut loss)?;
    map_cels(&mut document, file, &palette, &layers, &mut loss)?;
    let consumed_user_data = map_tags(&mut document, file, &mut loss)?;
    collect_extra_chunk_losses(file, &consumed_user_data, &mut loss);

    Ok(AsepriteImport {
        document,
        report: loss.finish(),
    })
}

fn core_error(error: pixel_core::Error) -> AsepriteError {
    AsepriteError::new("invalid-document", error.to_string())
}

#[derive(Default)]
struct LossCollector {
    counts: BTreeMap<&'static str, usize>,
}

impl LossCollector {
    fn add(&mut self, code: &'static str) {
        self.add_count(code, 1);
    }

    fn add_count(&mut self, code: &'static str, count: usize) {
        if count == 0 {
            return;
        }
        *self.counts.entry(code).or_insert(0) += count;
    }

    fn finish(self) -> ImportLossReport {
        let items = self
            .counts
            .into_iter()
            .map(|(code, count)| {
                let (severity, message) = loss_meta(code);
                ImportLossItem {
                    code: code.to_string(),
                    severity,
                    message: message.to_string(),
                    count: if count > 1 { Some(count) } else { None },
                }
            })
            .collect();
        ImportLossReport {
            source_format: "aseprite".to_string(),
            items,
        }
    }
}

fn loss_meta(code: &str) -> (ImportLossSeverity, &'static str) {
    match code {
        "indexed-to-rgba" => (
            ImportLossSeverity::Info,
            "Indexed-color pixels were converted to RGBA8 using the file palette.",
        ),
        "grayscale-to-rgba" => (
            ImportLossSeverity::Info,
            "Grayscale pixels were converted to RGBA8.",
        ),
        "palette-truncated" => (
            ImportLossSeverity::Warning,
            "The palette was truncated to the first 32 colors.",
        ),
        "palette-entry-name-dropped" => (
            ImportLossSeverity::Warning,
            "Palette entry names are not supported and were dropped.",
        ),
        "layer-background-flag-ignored" => (
            ImportLossSeverity::Warning,
            "A layer's background flag was ignored; the layer was imported as a normal layer.",
        ),
        "blend-mode-mapped" => (
            ImportLossSeverity::Warning,
            "An unsupported layer blend mode was mapped to Normal.",
        ),
        "cel-opacity-baked" => (
            ImportLossSeverity::Info,
            "Cel opacity was baked into the cel's pixel alpha.",
        ),
        "cel-z-index-ignored" => (
            ImportLossSeverity::Warning,
            "Cel z-index is not supported and was ignored.",
        ),
        "cel-extra-ignored" => (
            ImportLossSeverity::Warning,
            "A cel extra chunk was ignored.",
        ),
        "linked-cel-unresolved" => (
            ImportLossSeverity::Warning,
            "A linked cel could not be resolved and was dropped.",
        ),
        "tilemap-layer-dropped" => (
            ImportLossSeverity::Warning,
            "A tilemap layer (and its cels) was dropped.",
        ),
        "reference-layer-dropped" => (
            ImportLossSeverity::Warning,
            "A reference layer was dropped.",
        ),
        "slice-ignored" => (ImportLossSeverity::Warning, "Slice chunks were ignored."),
        "user-data-ignored" => (
            ImportLossSeverity::Warning,
            "User data chunks were ignored.",
        ),
        "external-files-ignored" => (
            ImportLossSeverity::Warning,
            "External files chunks were ignored.",
        ),
        "mask-ignored" => (ImportLossSeverity::Warning, "Mask chunks were ignored."),
        "tag-repeat-ignored" => (
            ImportLossSeverity::Warning,
            "Tag repeat count is not supported and was ignored.",
        ),
        "tag-range-clamped" => (
            ImportLossSeverity::Warning,
            "A tag frame range was clamped to the document frames.",
        ),
        "frame-duration-clamped" => (
            ImportLossSeverity::Warning,
            "A frame duration was clamped to the 60000 ms limit.",
        ),
        "frame-duration-defaulted" => (
            ImportLossSeverity::Warning,
            "A frame with no duration or header speed defaulted to 100 ms.",
        ),
        "color-profile-ignored" => (
            ImportLossSeverity::Warning,
            "The color profile chunk was ignored; pixel values were imported unchanged.",
        ),
        "unknown-chunk-ignored" => (ImportLossSeverity::Warning, "An unknown chunk was ignored."),
        "tileset-ignored" => (ImportLossSeverity::Warning, "Tileset chunks were ignored."),
        "cel-opacity-ignored" => (
            ImportLossSeverity::Warning,
            "A linked cel's opacity could not be baked and was ignored.",
        ),
        "layer-opacity-ignored" => (
            ImportLossSeverity::Warning,
            "A layer opacity field marked invalid by the header flags was ignored.",
        ),
        _ => (
            ImportLossSeverity::Warning,
            "An unsupported feature was ignored.",
        ),
    }
}

fn map_frame_duration(frame_duration: u16, header_speed: u16, loss: &mut LossCollector) -> u32 {
    let raw = if frame_duration > 0 {
        u32::from(frame_duration)
    } else {
        u32::from(header_speed)
    };
    if raw == 0 {
        loss.add("frame-duration-defaulted");
        return DEFAULT_FRAME_DURATION_MS;
    }
    if raw > MAX_FRAME_DURATION_MS {
        loss.add("frame-duration-clamped");
        return MAX_FRAME_DURATION_MS;
    }
    raw
}

struct PaletteData {
    /// Complete palette indexed by Aseprite color index (used to convert pixels
    /// before the Dotweave palette is truncated to 32 swatches).
    colors: BTreeMap<u32, Color>,
    /// Document palette (first at most 32 entries, ascending index order).
    doc_colors: Vec<Color>,
}

impl PaletteData {
    fn lookup(&self, index: u8) -> Option<Color> {
        self.colors.get(&u32::from(index)).copied()
    }
}

fn extract_palette(file: &AsepriteFile, loss: &mut LossCollector) -> PaletteData {
    let has_new = file.frames.iter().any(|frame| {
        frame
            .chunks
            .iter()
            .any(|chunk| matches!(chunk, AsepriteChunk::Palette(_)))
    });
    let mut colors: BTreeMap<u32, Color> = BTreeMap::new();
    let mut named_entries = 0usize;
    if has_new {
        for frame in &file.frames {
            for chunk in &frame.chunks {
                if let AsepriteChunk::Palette(palette) = chunk {
                    for (offset, entry) in palette.entries.iter().enumerate() {
                        if entry.name.is_some() {
                            named_entries += 1;
                        }
                        let index = palette.first_index.saturating_add(offset as u32);
                        colors.insert(index, Color::rgba(entry.r, entry.g, entry.b, entry.a));
                    }
                }
            }
        }
    } else {
        let mut fallback_index = 0u32;
        for frame in &file.frames {
            for chunk in &frame.chunks {
                if let AsepriteChunk::OldPalette(palette) = chunk {
                    for (offset, rgb) in palette.entries.iter().enumerate() {
                        let color = if palette.six_bit {
                            let scale = |value: u8| {
                                let six = value.min(63);
                                (six << 2) | (six >> 4)
                            };
                            Color::rgb(scale(rgb[0]), scale(rgb[1]), scale(rgb[2]))
                        } else {
                            Color::rgb(rgb[0], rgb[1], rgb[2])
                        };
                        let index = palette
                            .indices
                            .get(offset)
                            .copied()
                            .unwrap_or(fallback_index);
                        fallback_index = index.saturating_add(1);
                        colors.insert(index, color);
                    }
                }
            }
        }
    }
    if named_entries > 0 {
        loss.add_count("palette-entry-name-dropped", named_entries);
    }
    if colors.len() > 32 {
        loss.add_count("palette-truncated", colors.len() - 32);
    }
    let doc_colors = colors.values().take(32).copied().collect();
    PaletteData { colors, doc_colors }
}

struct LayerSlot {
    doc_id: String,
    is_background: bool,
}

fn map_layers(
    document: &mut Document,
    file: &AsepriteFile,
    header_flags: u32,
    loss: &mut LossCollector,
) -> Result<Vec<Option<LayerSlot>>, AsepriteError> {
    // Aseprite stores the layer definitions once in frame 0. Repeated Layer
    // chunks in later frames (emitted by some writers) are redundant and are
    // ignored; only the first frame defines the layer stack.
    let chunks = file
        .frames
        .first()
        .map(|frame| frame.chunks.as_slice())
        .unwrap_or(&[]);
    let raw_layers: Vec<&AsepriteLayer> = chunks
        .iter()
        .filter_map(|chunk| match chunk {
            AsepriteChunk::Layer(layer) => Some(layer),
            _ => None,
        })
        .collect();
    if raw_layers.is_empty() {
        return Err(AsepriteError::new(
            "no-usable-layers",
            "file defines no layers",
        ));
    }

    let mut slots: Vec<Option<LayerSlot>> = Vec::with_capacity(raw_layers.len());
    let mut parent_of: Vec<Option<usize>> = Vec::with_capacity(raw_layers.len());
    let mut stack: Vec<Option<usize>> = Vec::new();
    let mut next_id = 1usize;

    for (index, layer) in raw_layers.iter().enumerate() {
        let level = usize::from(layer.child_level);
        stack.truncate(level);
        while stack.len() < level {
            stack.push(None);
        }
        let parent = stack.last().copied().flatten();
        if level > 0 {
            let Some(parent_index) = parent else {
                return Err(AsepriteError::new(
                    "invalid-layer-hierarchy",
                    format!(
                        "layer {:?} has child level {level} without a parent group",
                        layer.name
                    ),
                ));
            };
            if raw_layers
                .get(parent_index)
                .map(|parent_layer| parent_layer.layer_type)
                != Some(1)
            {
                return Err(AsepriteError::new(
                    "invalid-layer-hierarchy",
                    format!(
                        "layer {:?} has child level {level} but its parent is not a group",
                        layer.name
                    ),
                ));
            }
        }
        stack.push(Some(index));
        parent_of.push(parent);

        match layer.layer_type {
            0 | 1 => {}
            2 => {
                loss.add("tilemap-layer-dropped");
                slots.push(None);
                continue;
            }
            other => {
                return Err(AsepriteError::new(
                    "unsupported-layer-type",
                    format!("layer {:?} has unsupported type {other}", layer.name),
                ));
            }
        }
        if layer.flags & 64 != 0 {
            loss.add("reference-layer-dropped");
            slots.push(None);
            continue;
        }

        let is_group = layer.layer_type == 1;
        let is_background = layer.flags & 8 != 0;
        if is_background {
            loss.add("layer-background-flag-ignored");
        }
        let visible = layer.flags & 1 != 0;
        let locked = (layer.flags & 2 == 0) || (layer.flags & 4 != 0);
        let opacity_valid = if is_group {
            header_flags & 2 != 0
        } else {
            header_flags & 1 != 0
        };
        let blend_valid = if is_group {
            header_flags & 2 != 0
        } else {
            true
        };
        let opacity = if opacity_valid {
            layer.opacity
        } else {
            if layer.opacity != 255 {
                loss.add("layer-opacity-ignored");
            }
            255
        };
        let blend = if blend_valid {
            map_blend_mode(layer.blend_mode, loss)
        } else {
            BlendMode::Normal
        };

        let mut parent_doc = None;
        let mut cursor = parent;
        while let Some(parent_index) = cursor {
            if let Some(slot) = slots.get(parent_index).and_then(|slot| slot.as_ref()) {
                parent_doc = Some(slot.doc_id.clone());
                break;
            }
            cursor = parent_of.get(parent_index).copied().flatten();
            if parent_doc.is_some() {
                break;
            }
        }

        let id = format!("L{next_id}");
        next_id += 1;
        let mut doc_layer = if is_group {
            Layer::new_group(id.clone(), layer.name.clone())
        } else {
            Layer::new(id.clone(), layer.name.clone())
        }
        .map_err(core_error)?
        .with_visible(visible)
        .with_locked(locked)
        .with_opacity(opacity)
        .with_blend(blend);
        if let Some(parent) = parent_doc {
            doc_layer = doc_layer.with_group(Some(parent));
        }
        document.add_layer(doc_layer).map_err(core_error)?;
        slots.push(Some(LayerSlot {
            doc_id: id,
            is_background,
        }));
    }

    if !document.layers().iter().any(|layer| !layer.is_group()) {
        return Err(AsepriteError::new(
            "no-usable-layers",
            "file has no usable non-group layers after dropping tilemap/reference layers",
        ));
    }
    Ok(slots)
}

fn map_blend_mode(raw: u16, loss: &mut LossCollector) -> BlendMode {
    match raw {
        0 => BlendMode::Normal,
        1 => BlendMode::Multiply,
        2 => BlendMode::Screen,
        3 => BlendMode::Overlay,
        4 => BlendMode::Darken,
        5 => BlendMode::Lighten,
        _ => {
            loss.add("blend-mode-mapped");
            BlendMode::Normal
        }
    }
}

struct PixelCel {
    layer_index: usize,
    frame_index: usize,
    offset: IVec2,
    image: Image,
}

struct LinkedCel {
    layer_index: usize,
    frame_index: usize,
    offset: IVec2,
    opacity: u8,
    target_frame: usize,
}

enum OrderedCel {
    Pixel(usize),
    Linked(usize),
}

enum CelRef {
    Pixel(usize),
    Linked { target_frame: usize },
}

fn map_cels(
    document: &mut Document,
    file: &AsepriteFile,
    palette: &PaletteData,
    layers: &[Option<LayerSlot>],
    loss: &mut LossCollector,
) -> Result<(), AsepriteError> {
    let depth = file.header.depth;
    let transparent_index = file.header.transparent_index;
    let frame_count = file.frames.len();

    let mut pixel_cels: Vec<PixelCel> = Vec::new();
    let mut linked_cels: Vec<LinkedCel> = Vec::new();
    let mut ordered: Vec<OrderedCel> = Vec::new();
    let mut by_key: BTreeMap<(usize, usize), CelRef> = BTreeMap::new();

    for (frame_index, frame) in file.frames.iter().enumerate() {
        for chunk in &frame.chunks {
            let cel = match chunk {
                AsepriteChunk::Cel(cel) => cel,
                _ => continue,
            };
            let layer_index = usize::from(cel.layer_index);
            let slot = match layers.get(layer_index) {
                Some(Some(slot)) => slot,
                Some(None) => continue,
                None => {
                    return Err(AsepriteError::new(
                        "invalid-cel",
                        format!("cel references unknown layer index {layer_index}"),
                    ));
                }
            };
            let is_group = document
                .layer(&slot.doc_id)
                .map(|layer| layer.is_group())
                .unwrap_or(false);
            if is_group {
                return Err(AsepriteError::new(
                    "invalid-cel",
                    format!("cel references group layer index {layer_index}"),
                ));
            }
            if cel.z_index != 0 {
                loss.add("cel-z-index-ignored");
            }
            let key = (layer_index, frame_index);
            if by_key.contains_key(&key) {
                return Err(AsepriteError::new(
                    "duplicate-cel",
                    format!("layer {layer_index} frame {frame_index} has more than one cel"),
                ));
            }
            match &cel.data {
                AsepriteCelData::Raw {
                    width,
                    height,
                    pixels,
                }
                | AsepriteCelData::Compressed {
                    width,
                    height,
                    pixels,
                } => {
                    let (width, height, mut data) = CelConversion {
                        depth,
                        palette,
                        transparent_index,
                        is_background: slot.is_background,
                    }
                    .convert(*width, *height, pixels, loss)?;
                    if cel.opacity != 255 {
                        bake_opacity(&mut data, cel.opacity);
                        loss.add("cel-opacity-baked");
                    }
                    let image = Image::new(width, height, data).map_err(core_error)?;
                    let pixel_index = pixel_cels.len();
                    pixel_cels.push(PixelCel {
                        layer_index,
                        frame_index,
                        offset: IVec2::new(i32::from(cel.x), i32::from(cel.y)),
                        image,
                    });
                    by_key.insert(key, CelRef::Pixel(pixel_index));
                    ordered.push(OrderedCel::Pixel(pixel_index));
                }
                AsepriteCelData::Linked { frame_position } => {
                    let linked_index = linked_cels.len();
                    let target_frame = usize::from(*frame_position);
                    linked_cels.push(LinkedCel {
                        layer_index,
                        frame_index,
                        offset: IVec2::new(i32::from(cel.x), i32::from(cel.y)),
                        opacity: cel.opacity,
                        target_frame,
                    });
                    by_key.insert(key, CelRef::Linked { target_frame });
                    ordered.push(OrderedCel::Linked(linked_index));
                }
                AsepriteCelData::Tilemap { .. } => {
                    loss.add("tilemap-layer-dropped");
                }
            }
        }
    }

    let mut resolved: Vec<Option<usize>> = vec![None; linked_cels.len()];
    let mut members: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for (linked_index, linked) in linked_cels.iter().enumerate() {
        let source = resolve_link(
            linked.layer_index,
            linked.target_frame,
            frame_count,
            &by_key,
        );
        match source {
            Some(pixel_index) => {
                resolved[linked_index] = Some(pixel_index);
                if linked.opacity != 255 {
                    loss.add("cel-opacity-ignored");
                }
                members.entry(pixel_index).or_default().push(linked_index);
            }
            None => loss.add("linked-cel-unresolved"),
        }
    }

    let mut groups: Vec<Option<String>> = vec![None; pixel_cels.len()];
    let mut group_assignments: Vec<(String, usize)> = Vec::new();
    let mut next_group = 1usize;
    for (pixel_index, group_members) in &members {
        if group_members.is_empty() {
            continue;
        }
        group_assignments.push((format!("K{next_group}"), *pixel_index));
        next_group += 1;
    }
    for (group_id, pixel_index) in group_assignments {
        let placeholder = Image::transparent(1, 1).map_err(core_error)?;
        let image = {
            let pixel = pixel_cels
                .get_mut(pixel_index)
                .ok_or_else(|| AsepriteError::new("invalid-cel", "link source cel is missing"))?;
            std::mem::replace(&mut pixel.image, placeholder)
        };
        document
            .add_link_group(group_id.clone(), image)
            .map_err(core_error)?;
        if let Some(slot) = groups.get_mut(pixel_index) {
            *slot = Some(group_id);
        }
    }

    let mut next_cel_id = 0usize;
    for entry in ordered {
        match entry {
            OrderedCel::Pixel(pixel_index) => {
                let Some(pixel) = pixel_cels.get(pixel_index) else {
                    continue;
                };
                let layer = layer_doc_id(layers, pixel.layer_index)?;
                let cel = match groups.get(pixel_index).and_then(|group| group.as_ref()) {
                    Some(group) => Cel::new_linked(
                        format!("C{next_cel_id}"),
                        layer,
                        format!("F{}", pixel.frame_index),
                        group.clone(),
                    )
                    .map_err(core_error)?
                    .with_offset(pixel.offset),
                    None => Cel::new(
                        format!("C{next_cel_id}"),
                        layer,
                        format!("F{}", pixel.frame_index),
                        pixel.image.clone(),
                    )
                    .map_err(core_error)?
                    .with_offset(pixel.offset),
                };
                document.add_cel(cel).map_err(core_error)?;
                next_cel_id += 1;
            }
            OrderedCel::Linked(linked_index) => {
                let Some(linked) = linked_cels.get(linked_index) else {
                    continue;
                };
                let Some(pixel_index) = resolved.get(linked_index).copied().flatten() else {
                    continue;
                };
                let Some(group) = groups.get(pixel_index).and_then(|group| group.as_ref()) else {
                    return Err(AsepriteError::new(
                        "invalid-cel",
                        "resolved linked cel has no link group",
                    ));
                };
                let layer = layer_doc_id(layers, linked.layer_index)?;
                let cel = Cel::new_linked(
                    format!("C{next_cel_id}"),
                    layer,
                    format!("F{}", linked.frame_index),
                    group.clone(),
                )
                .map_err(core_error)?
                .with_offset(linked.offset);
                document.add_cel(cel).map_err(core_error)?;
                next_cel_id += 1;
            }
        }
    }
    Ok(())
}

fn layer_doc_id(layers: &[Option<LayerSlot>], layer_index: usize) -> Result<String, AsepriteError> {
    layers
        .get(layer_index)
        .and_then(|slot| slot.as_ref())
        .map(|slot| slot.doc_id.clone())
        .ok_or_else(|| {
            AsepriteError::new(
                "no-usable-layers",
                format!("cel references missing layer {layer_index}"),
            )
        })
}

fn resolve_link(
    layer_index: usize,
    target_frame: usize,
    frame_count: usize,
    by_key: &BTreeMap<(usize, usize), CelRef>,
) -> Option<usize> {
    let mut current = target_frame;
    let mut visited: BTreeSet<usize> = BTreeSet::new();
    for _ in 0..=frame_count {
        if current >= frame_count || !visited.insert(current) {
            return None;
        }
        match by_key.get(&(layer_index, current)) {
            Some(CelRef::Pixel(index)) => return Some(*index),
            Some(CelRef::Linked { target_frame }) => current = *target_frame,
            None => return None,
        }
    }
    None
}

struct CelConversion<'a> {
    depth: AsepriteDepth,
    palette: &'a PaletteData,
    transparent_index: u8,
    is_background: bool,
}

impl CelConversion<'_> {
    fn convert(
        self,
        width: u16,
        height: u16,
        pixels: &[u8],
        loss: &mut LossCollector,
    ) -> Result<(u32, u32, Vec<u8>), AsepriteError> {
        let depth = self.depth;
        let palette = self.palette;
        let transparent_index = self.transparent_index;
        let is_background = self.is_background;
        if width == 0 || height == 0 {
            return Err(AsepriteError::new(
                "invalid-cel",
                format!("cel {width}x{height} has a zero dimension"),
            ));
        }
        let count = usize::from(width)
            .checked_mul(usize::from(height))
            .ok_or_else(|| AsepriteError::new("invalid-cel", "cel pixel count overflow"))?;
        let expected = count
            .checked_mul(depth.bytes_per_pixel())
            .ok_or_else(|| AsepriteError::new("invalid-cel", "cel byte length overflow"))?;
        if pixels.len() != expected {
            return Err(AsepriteError::new(
                "invalid-cel",
                format!(
                    "cel {width}x{height} has {} pixel bytes, expected {expected}",
                    pixels.len()
                ),
            ));
        }
        let mut out = Vec::with_capacity(count.saturating_mul(4));
        match depth {
            AsepriteDepth::Rgba32 => out.extend_from_slice(pixels),
            AsepriteDepth::Grayscale16 => {
                for pair in pixels.as_chunks::<2>().0 {
                    let gray = pair[0];
                    out.extend_from_slice(&[gray, gray, gray, pair[1]]);
                }
                loss.add("grayscale-to-rgba");
            }
            AsepriteDepth::Indexed8 => {
                for &index in pixels {
                    let mut color = if index == transparent_index && !is_background {
                        palette.lookup(index).unwrap_or(Color::rgba(0, 0, 0, 0))
                    } else {
                        palette.lookup(index).ok_or_else(|| {
                            AsepriteError::new(
                                "missing-palette-entry",
                                format!(
                                    "indexed pixel uses palette index {index} but the palette has no such entry"
                                ),
                            )
                        })?
                    };
                    if index == transparent_index && !is_background {
                        color.a = 0;
                    }
                    out.extend_from_slice(&[color.r, color.g, color.b, color.a]);
                }
                loss.add("indexed-to-rgba");
            }
        }
        Ok((u32::from(width), u32::from(height), out))
    }
}

fn bake_opacity(data: &mut [u8], opacity: u8) {
    for chunk in data.as_chunks_mut::<4>().0 {
        let alpha = u32::from(chunk[3]);
        chunk[3] = ((alpha * u32::from(opacity) + 127) / 255) as u8;
    }
}

fn map_tags(
    document: &mut Document,
    file: &AsepriteFile,
    loss: &mut LossCollector,
) -> Result<BTreeSet<(usize, usize)>, AsepriteError> {
    let frame_count = file.frames.len();
    if frame_count == 0 {
        return Ok(BTreeSet::new());
    }
    let last_frame = frame_count - 1;
    let mut raw_tags: Vec<(&AsepriteTag, Option<[u8; 4]>)> = Vec::new();
    let mut consumed_user_data: BTreeSet<(usize, usize)> = BTreeSet::new();
    for (frame_index, frame) in file.frames.iter().enumerate() {
        let chunks = &frame.chunks;
        let mut chunk_index = 0;
        while chunk_index < chunks.len() {
            if let AsepriteChunk::Tags(tags) = &chunks[chunk_index] {
                // A Tags chunk may be followed by one User Data chunk per tag,
                // in tag order; that color (with alpha) is the current tag color.
                let mut user_data_index = chunk_index + 1;
                for tag in tags {
                    let mut user_color = None;
                    if let Some(AsepriteChunk::UserData(user_data)) = chunks.get(user_data_index) {
                        consumed_user_data.insert((frame_index, user_data_index));
                        user_data_index += 1;
                        user_color = user_data.color;
                        if user_data.flags & !2 != 0 {
                            loss.add("user-data-ignored");
                        }
                    }
                    raw_tags.push((tag, user_color));
                }
            }
            chunk_index += 1;
        }
    }
    for (index, (tag, user_color)) in raw_tags.iter().enumerate() {
        let mut from = usize::from(tag.from_frame);
        let mut to = usize::from(tag.to_frame);
        if from > last_frame || to > last_frame {
            from = from.min(last_frame);
            to = to.min(last_frame);
            loss.add("tag-range-clamped");
        }
        if tag.repeat > 1 {
            loss.add("tag-repeat-ignored");
        }
        let direction = match tag.direction {
            0 => TagDirection::Forward,
            1 => TagDirection::Reverse,
            2 => TagDirection::PingPong,
            3 => TagDirection::PingPongReverse,
            other => {
                return Err(AsepriteError::new(
                    "invalid-tags",
                    format!("tag {:?} has unsupported direction {other}", tag.name),
                ));
            }
        };
        let color = match user_color {
            Some([r, g, b, a]) => Color::rgba(*r, *g, *b, *a),
            None => Color::rgba(tag.color[0], tag.color[1], tag.color[2], 255),
        };
        let tag = Tag::new(
            format!("T{}", index + 1),
            sanitize_tag_name(&tag.name),
            format!("F{from}"),
            format!("F{to}"),
            color,
            direction,
        )
        .map_err(core_error)?;
        document.add_tag(tag).map_err(core_error)?;
    }
    Ok(consumed_user_data)
}

fn sanitize_tag_name(raw: &str) -> String {
    if raw.trim().is_empty() {
        return "Tag".to_string();
    }
    if raw.len() <= 200 {
        return raw.to_string();
    }
    let mut end = 200;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    raw[..end].to_string()
}

fn collect_extra_chunk_losses(
    file: &AsepriteFile,
    consumed_user_data: &BTreeSet<(usize, usize)>,
    loss: &mut LossCollector,
) {
    for (frame_index, frame) in file.frames.iter().enumerate() {
        for (chunk_index, chunk) in frame.chunks.iter().enumerate() {
            match chunk {
                AsepriteChunk::ColorProfile(_) => loss.add("color-profile-ignored"),
                AsepriteChunk::UserData(_) => {
                    if !consumed_user_data.contains(&(frame_index, chunk_index)) {
                        loss.add("user-data-ignored");
                    }
                }
                AsepriteChunk::Other { kind } => match *kind {
                    0x2006 => loss.add("cel-extra-ignored"),
                    0x2008 => loss.add("external-files-ignored"),
                    0x2016 => loss.add("mask-ignored"),
                    0x2022 => loss.add("slice-ignored"),
                    0x2023 => loss.add("tileset-ignored"),
                    _ => loss.add("unknown-chunk-ignored"),
                },
                _ => {}
            }
        }
    }
}
