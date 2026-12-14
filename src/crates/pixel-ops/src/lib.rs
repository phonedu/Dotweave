//! Public scoped compositor and buffer primitives for layered pixel documents.
//!
//! `pixel-render` keeps the preview-aware renderer; this crate is the
//! render-free boundary for merge/flatten tools  that need the exact
//! same group-buffer blend semantics without depending on the renderer.

#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use pixel_core::{BlendMode, Color, Document, Error, IRect, IVec2, Image, Result, MAX_CEL_PIXELS};

/// Default peak scratch budget for nested group buffers (64 MiB).
pub const DEFAULT_MAX_SCRATCH_BYTES: usize = 64 * 1024 * 1024;

/// Peak group-buffer accounting for one composite call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompositeBudget {
    limit: usize,
    current: usize,
    peak: usize,
}

impl Default for CompositeBudget {
    fn default() -> Self {
        Self::with_limit(DEFAULT_MAX_SCRATCH_BYTES)
    }
}

impl CompositeBudget {
    /// A budget that allows `limit` bytes of group buffers at peak.
    pub fn with_limit(limit: usize) -> Self {
        CompositeBudget {
            limit,
            current: 0,
            peak: 0,
        }
    }

    /// Maximum allowed peak bytes.
    pub fn limit(&self) -> usize {
        self.limit
    }

    /// Peak bytes observed so far.
    pub fn peak(&self) -> usize {
        self.peak
    }

    /// Bytes currently charged (0 outside a composite call).
    pub fn current(&self) -> usize {
        self.current
    }

    /// Clear the current/peak counters for reuse.
    pub fn reset(&mut self) {
        self.current = 0;
        self.peak = 0;
    }

    fn charge(&mut self, bytes: usize) -> Result<()> {
        let Some(next) = self.current.checked_add(bytes) else {
            return Err(Error::InvalidArgument(
                "group buffer budget overflow".to_string(),
            ));
        };
        if next > self.limit {
            return Err(Error::InvalidArgument(format!(
                "group buffer budget exceeded: {next} > {} bytes",
                self.limit
            )));
        }
        self.current = next;
        self.peak = self.peak.max(next);
        Ok(())
    }

    fn release(&mut self, bytes: usize) {
        self.current = self.current.saturating_sub(bytes);
    }
}

/// Composite `frame_id` over `rect` into a new rect-sized image.
///
/// The result is transparent where no cel covers the rect. `include_hidden`
/// is for tools that need hidden layers; normal export passes `false`.
/// `rect` must be non-empty and inside `document.canvas`; unknown frames
/// return `not_found`.
pub fn compose_frame(
    document: &Document,
    frame_id: &str,
    rect: IRect,
    include_hidden: bool,
) -> Result<Image> {
    let mut budget = CompositeBudget::default();
    compose_frame_with_budget(document, frame_id, rect, include_hidden, &mut budget)
}

/// [`compose_frame`] with an explicit group-buffer budget.
pub fn compose_frame_with_budget(
    document: &Document,
    frame_id: &str,
    rect: IRect,
    include_hidden: bool,
    budget: &mut CompositeBudget,
) -> Result<Image> {
    if document.frame(frame_id).is_none() {
        return Err(Error::NotFound(format!("frame {frame_id} does not exist")));
    }
    let rect = validate_rect(document, rect)?;
    let mut buf = vec![0u8; buffer_len(rect)?];
    composite_scope(
        &mut buf,
        document,
        rect,
        frame_id,
        None,
        include_hidden,
        budget,
    )?;
    Image::new(rect.width, rect.height, buf)
}

/// Composite only `layer_ids` (bottom to top) over `rect` into a new image.
///
/// This is the merge/flatten building block: the caller picks the layers and
/// pays their opacity/blend exactly once. Groups are not accepted (use
/// [`composite_scope`] for group buffers); visibility is the caller's policy.
pub fn compose_layers(
    document: &Document,
    frame_id: &str,
    rect: IRect,
    layer_ids: &[&str],
) -> Result<Image> {
    if document.frame(frame_id).is_none() {
        return Err(Error::NotFound(format!("frame {frame_id} does not exist")));
    }
    let rect = validate_rect(document, rect)?;
    for (index, id) in layer_ids.iter().enumerate() {
        if layer_ids[..index].contains(id) {
            return Err(Error::InvalidArgument(format!(
                "layer {id} appears twice in the compose list"
            )));
        }
    }
    let mut target = vec![0u8; buffer_len(rect)?];
    for id in layer_ids {
        let layer = document
            .layer(id)
            .ok_or_else(|| Error::NotFound(format!("layer {id} does not exist")))?;
        if layer.is_group() {
            return Err(Error::InvalidArgument(format!(
                "layer {id} is a group and cannot be composed as a leaf"
            )));
        }
        let Some(cel) = document.cel(id, frame_id) else {
            continue;
        };
        let image = document
            .cel_image(id, frame_id)
            .ok_or_else(|| Error::Internal("linked cel image missing".to_string()))?;
        composite_image_region(
            &mut target,
            rect,
            layer.opacity(),
            layer.blend(),
            image,
            cel.offset(),
        )?;
    }
    Image::new(rect.width, rect.height, target)
}

/// Composite a layer scope (direct children of `parent`) into `target`.
///
/// `target` is a rect-sized RGBA buffer. Groups are composed into their own
/// buffers first, then applied once with the group's opacity and blend mode
/// .
pub fn composite_scope(
    target: &mut [u8],
    document: &Document,
    rect: IRect,
    frame_id: &str,
    parent: Option<&str>,
    include_hidden: bool,
    budget: &mut CompositeBudget,
) -> Result<()> {
    if document.frame(frame_id).is_none() {
        return Err(Error::NotFound(format!("frame {frame_id} does not exist")));
    }
    if target.len() != buffer_len(rect)? {
        return Err(Error::InvalidArgument(
            "composite target length mismatch".to_string(),
        ));
    }
    if let Some(parent) = parent {
        let Some(layer) = document.layer(parent) else {
            return Err(Error::NotFound(format!("group {parent} does not exist")));
        };
        if !layer.is_group() {
            return Err(Error::InvalidArgument(format!(
                "layer {parent} is not a group"
            )));
        }
    }
    composite_scope_inner(
        target,
        document,
        rect,
        frame_id,
        parent,
        include_hidden,
        budget,
    )
}

#[allow(clippy::too_many_arguments)]
fn composite_scope_inner(
    target: &mut [u8],
    document: &Document,
    rect: IRect,
    frame_id: &str,
    parent: Option<&str>,
    include_hidden: bool,
    budget: &mut CompositeBudget,
) -> Result<()> {
    for layer in document.layers() {
        if layer.group().map(String::as_str) != parent {
            continue;
        }
        if !layer.visible() && !include_hidden {
            continue;
        }
        if layer.is_group() {
            if layer.opacity() == 0 || !has_children(document, layer.id()) {
                continue;
            }
            let bytes = buffer_len(rect)?;
            budget.charge(bytes)?;
            let mut group_buf = vec![0u8; bytes];
            let result = composite_scope_inner(
                &mut group_buf,
                document,
                rect,
                frame_id,
                Some(layer.id()),
                include_hidden,
                budget,
            );
            budget.release(bytes);
            result?;
            composite_buffer(target, layer.opacity(), layer.blend(), &group_buf)?;
            continue;
        }
        let Some(cel) = document.cel(layer.id(), frame_id) else {
            continue;
        };
        let image = document
            .cel_image(layer.id(), frame_id)
            .ok_or_else(|| Error::Internal("linked cel image missing".to_string()))?;
        composite_image_region(
            target,
            rect,
            layer.opacity(),
            layer.blend(),
            image,
            cel.offset(),
        )?;
    }
    Ok(())
}

fn has_children(document: &Document, group: &str) -> bool {
    document
        .layers()
        .iter()
        .any(|child| child.group().is_some_and(|parent| parent == group))
}

/// Composite a rect-sized group buffer onto a rect-sized target.
pub fn composite_buffer(
    target: &mut [u8],
    opacity: u8,
    blend: BlendMode,
    source: &[u8],
) -> Result<()> {
    if !source.len().is_multiple_of(4) || target.len() != source.len() {
        return Err(Error::InvalidArgument(
            "group buffer length mismatch".to_string(),
        ));
    }
    if opacity == 0 {
        return Ok(());
    }
    for offset in (0..source.len()).step_by(4) {
        let a = source[offset + 3];
        if a == 0 {
            continue;
        }
        composite_pixel(
            target,
            offset,
            Color::rgba(source[offset], source[offset + 1], source[offset + 2], a),
            opacity,
            blend,
        );
    }
    Ok(())
}

/// Composite an image placed at `offset` into a rect-local target buffer.
pub fn composite_image_region(
    buf: &mut [u8],
    rect: IRect,
    opacity: u8,
    blend: BlendMode,
    image: &Image,
    offset: IVec2,
) -> Result<()> {
    if buf.len() != buffer_len(rect)? {
        return Err(Error::InvalidArgument(
            "composite region target length mismatch".to_string(),
        ));
    }
    let data = image.data();
    let right = i64::from(rect.x) + i64::from(rect.width);
    let bottom = i64::from(rect.y) + i64::from(rect.height);

    for y in 0..image.height() {
        let dst_y = i64::from(offset.y) + i64::from(y);
        if dst_y < i64::from(rect.y) || dst_y >= bottom {
            continue;
        }
        for x in 0..image.width() {
            let dst_x = i64::from(offset.x) + i64::from(x);
            if dst_x < i64::from(rect.x) || dst_x >= right {
                continue;
            }
            let Ok(dst_x) = i32::try_from(dst_x) else {
                continue;
            };
            let Ok(dst_y) = i32::try_from(dst_y) else {
                continue;
            };
            let src = ((y as usize * image.width() as usize) + x as usize) * 4;
            let a = data[src + 3];
            if a == 0 {
                continue;
            }
            let dst =
                (((dst_y - rect.y) as usize * rect.width as usize) + (dst_x - rect.x) as usize) * 4;
            composite_pixel(
                buf,
                dst,
                Color::rgba(data[src], data[src + 1], data[src + 2], a),
                opacity,
                blend,
            );
        }
    }
    Ok(())
}

/// Composite `src` (effective alpha `src.a * opacity / 255`) over the
/// straight-alpha destination with a separable blend mode. The formula keeps
/// source-over semantics.
///
/// # Panics
/// Panics if `dst_off + 4 > dst.len`; callers use it on validated buffers.
pub fn composite_pixel(dst: &mut [u8], dst_off: usize, src: Color, opacity: u8, blend: BlendMode) {
    let sa = src.a as u32 * opacity as u32 / 255;
    if sa == 0 {
        return;
    }

    let da = u32::from(dst[dst_off + 3]);
    let dr = u32::from(dst[dst_off]);
    let dg = u32::from(dst[dst_off + 1]);
    let db = u32::from(dst[dst_off + 2]);
    let alpha_num = sa * 255 + da * (255 - sa);
    let out_a = alpha_num / 255;
    if out_a == 0 {
        dst[dst_off..dst_off + 4].copy_from_slice(&[0, 0, 0, 0]);
        return;
    }

    if blend == BlendMode::Normal {
        let dst_contrib = da * (255 - sa) / 255;
        dst[dst_off] = ((u32::from(src.r) * sa + dr * dst_contrib) / out_a) as u8;
        dst[dst_off + 1] = ((u32::from(src.g) * sa + dg * dst_contrib) / out_a) as u8;
        dst[dst_off + 2] = ((u32::from(src.b) * sa + db * dst_contrib) / out_a) as u8;
        dst[dst_off + 3] = out_a as u8;
        return;
    }

    let blended = blend.blend([dr as u8, dg as u8, db as u8], [src.r, src.g, src.b]);
    let mix = |backdrop: u32, source: u32, blended: u32| {
        let numerator = backdrop * da * (255 - sa) + sa * ((255 - da) * source + da * blended);
        (numerator / alpha_num) as u8
    };
    dst[dst_off] = mix(dr, u32::from(src.r), u32::from(blended[0]));
    dst[dst_off + 1] = mix(dg, u32::from(src.g), u32::from(blended[1]));
    dst[dst_off + 2] = mix(db, u32::from(src.b), u32::from(blended[2]));
    dst[dst_off + 3] = out_a as u8;
}

/// Byte length of a rect-sized RGBA buffer.
pub fn buffer_len(rect: IRect) -> Result<usize> {
    let pixels = u64::from(rect.width)
        .checked_mul(u64::from(rect.height))
        .ok_or_else(|| Error::InvalidArgument("rect area overflow".to_string()))?;
    if pixels > u64::from(MAX_CEL_PIXELS) {
        return Err(Error::InvalidArgument(format!(
            "rect area {pixels} exceeds {MAX_CEL_PIXELS}"
        )));
    }
    usize::try_from(pixels)
        .ok()
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| Error::InvalidArgument("rect byte length overflow".to_string()))
}

fn validate_rect(document: &Document, rect: IRect) -> Result<IRect> {
    if rect.width == 0 || rect.height == 0 {
        return Err(Error::InvalidArgument(
            "composite rect must be non-empty".to_string(),
        ));
    }
    let canvas = document.canvas();
    let x1 = i64::from(rect.x) + i64::from(rect.width);
    let y1 = i64::from(rect.y) + i64::from(rect.height);
    if rect.x < 0 || rect.y < 0 || x1 > i64::from(canvas.width) || y1 > i64::from(canvas.height) {
        return Err(Error::OutOfBounds(
            "composite rect outside the canvas".to_string(),
        ));
    }
    Ok(rect)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;
    use pixel_core::{Cel, Edit, Editor, Frame, Layer, Size2};

    fn nested_doc() -> Document {
        let mut doc = Document::new(Size2::new(4, 4), "ops").unwrap();
        doc.add_frame(Frame::new("F0").unwrap()).unwrap();
        doc.add_layer(Layer::new_group("G1", "Outer").unwrap())
            .unwrap();
        doc.add_layer(Layer::new_group("G2", "Inner").unwrap())
            .unwrap();
        doc.add_layer(Layer::new("L1", "Layer").unwrap()).unwrap();
        doc.set_layer_group("G2", Some("G1")).unwrap();
        doc.set_layer_group("L1", Some("G2")).unwrap();
        doc.add_cel(
            Cel::new(
                "C1",
                "L1",
                "F0",
                Image::filled(4, 4, Color::rgb(1, 2, 3)).unwrap(),
            )
            .unwrap(),
        )
        .unwrap();
        doc
    }

    fn pair_doc() -> Document {
        let mut doc = Document::new(Size2::new(4, 4), "pair").unwrap();
        doc.add_frame(Frame::new("F0").unwrap()).unwrap();
        for (id, color) in [
            ("L1", Color::rgb(200, 10, 20)),
            ("L2", Color::rgb(10, 20, 200)),
        ] {
            doc.add_layer(Layer::new(id, id).unwrap()).unwrap();
            doc.add_cel(
                Cel::new(
                    format!("C_{id}"),
                    id,
                    "F0",
                    Image::filled(4, 4, color).unwrap(),
                )
                .unwrap(),
            )
            .unwrap();
        }
        doc
    }

    #[test]
    fn compose_layers_matches_the_full_frame_and_keeps_order() {
        let mut editor = Editor::new(pair_doc());
        editor
            .dispatch(Edit::LayerUpdate {
                id: "L2".into(),
                name: None,
                visible: None,
                locked: None,
                opacity: Some(128),
            })
            .unwrap();
        editor
            .dispatch(Edit::LayerSetBlend {
                id: "L2".into(),
                blend: BlendMode::Multiply,
            })
            .unwrap();
        let doc = editor.document();
        let rect = IRect::new(0, 0, 4, 4);

        let picked = compose_layers(doc, "F0", rect, &["L1", "L2"]).unwrap();
        let full = compose_frame(doc, "F0", rect, false).unwrap();
        assert_eq!(picked, full);

        let reversed = compose_layers(doc, "F0", rect, &["L2", "L1"]).unwrap();
        assert_ne!(picked, reversed, "layer order was ignored");
    }

    #[test]
    fn compose_layers_rejects_groups_and_missing_targets() {
        let doc = nested_doc();
        let rect = IRect::new(0, 0, 4, 4);
        assert!(compose_layers(&doc, "F0", rect, &["G1"]).is_err());
        assert!(compose_layers(&doc, "F0", rect, &["missing"]).is_err());
        assert!(compose_layers(&doc, "missing", rect, &["L1"]).is_err());
        assert!(compose_layers(&doc, "F0", IRect::new(3, 3, 2, 2), &["L1"]).is_err());
        assert!(compose_layers(&doc, "F0", rect, &["L1", "L1"]).is_err());
    }

    #[test]
    fn nested_group_buffers_are_budgeted_by_peak() {
        let doc = nested_doc();
        let rect = IRect::new(0, 0, 4, 4);
        let mut tight = CompositeBudget::with_limit(64);
        assert!(compose_frame_with_budget(&doc, "F0", rect, false, &mut tight).is_err());

        let mut enough = CompositeBudget::with_limit(128);
        let image = compose_frame_with_budget(&doc, "F0", rect, false, &mut enough).unwrap();
        assert_eq!(image.get_pixel(0, 0), Some(Color::rgb(1, 2, 3)));
        assert_eq!(enough.peak(), 128);
    }

    #[test]
    fn empty_frame_composes_to_transparency_but_missing_frame_errors() {
        let mut doc = Document::new(Size2::new(2, 2), "empty").unwrap();
        doc.add_frame(Frame::new("F0").unwrap()).unwrap();
        let image = compose_frame(&doc, "F0", IRect::new(0, 0, 2, 2), false).unwrap();
        assert_eq!(image.get_pixel(0, 0), Some(Color::TRANSPARENT));
        assert!(compose_frame(&doc, "missing", IRect::new(0, 0, 2, 2), false).is_err());
    }

    #[test]
    fn invalid_rects_and_targets_are_rejected() {
        let doc = nested_doc();
        assert!(compose_frame(&doc, "F0", IRect::new(0, 0, 0, 2), false).is_err());
        assert!(compose_frame(&doc, "F0", IRect::new(3, 3, 2, 2), false).is_err());
        let mut target = vec![0u8; 8];
        let mut budget = CompositeBudget::default();
        assert!(composite_scope(
            &mut target,
            &doc,
            IRect::new(0, 0, 4, 4),
            "F0",
            None,
            false,
            &mut budget,
        )
        .is_err());
        assert!(buffer_len(IRect::new(0, 0, u32::MAX, u32::MAX)).is_err());
    }

    #[test]
    fn budget_failure_releases_scratch_for_a_retry() {
        let doc = nested_doc();
        let rect = IRect::new(0, 0, 4, 4);
        let mut budget = CompositeBudget::with_limit(64);
        assert!(compose_frame_with_budget(&doc, "F0", rect, false, &mut budget).is_err());
        assert_eq!(budget.current(), 0, "failed call leaked a group buffer");
        assert_eq!(budget.peak(), 64);
        budget.reset();
        assert_eq!((budget.current(), budget.peak()), (0, 0));
        let mut retry = CompositeBudget::with_limit(128);
        compose_frame_with_budget(&doc, "F0", rect, false, &mut retry).unwrap();
        assert_eq!(retry.peak(), 128);
    }
}
