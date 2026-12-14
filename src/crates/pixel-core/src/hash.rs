//! Deterministic document hash (SHA-256).
//!
//! Used for tests and undo identity (`docs/ARCHITECTURE.md`
//!). The hash is *not* affected by `revision`, UI state, or file paths.

use sha2::{Digest, Sha256};

use crate::color::ColorMode;
use crate::document::{Cel, Document};

/// Compute the canonical SHA-256 hash of a document, returned as lowercase hex.
///
/// The canonical byte encoding is fixed and independent of struct layout:
///
/// 1. `name` (u32 LE length + UTF-8 bytes)
/// 2. `canvas.width`, `canvas.height` (u32 LE)
/// 3. `color_mode` (u8 tag; `Rgba8 = 0`)
/// 4. `background_color` (r, g, b, a)
/// 5. layers in bottom-to-top document order: id, name, visible, locked,
///    opacity, color label, blend mode
/// 6. frames in document order: id, `duration_ms`
/// 7. tags in document order: id, name, from, to, color, direction
/// 8. cels sorted by `(layer_id, frame_id)`: id, layer, frame, offset.x/y, image
/// 9. palette in document order: r, g, b, a
/// 10. preserved unknown ZIP assets, sorted by path: path, bytes
///
/// `revision`, UI state, file paths, and the stable `projectId` (identity, not
/// content; ) are intentionally excluded.
pub fn hash_document(doc: &Document) -> String {
    let mut h = Hasher::default();

    h.str(doc.name());
    h.u32(doc.canvas().width);
    h.u32(doc.canvas().height);
    match doc.color_mode() {
        ColorMode::Rgba8 => h.u8(0),
    }
    let background = doc.background_color();
    h.u8(background.r);
    h.u8(background.g);
    h.u8(background.b);
    h.u8(background.a);

    h.u32(doc.layers().len() as u32);
    for layer in doc.layers() {
        h.str(layer.id());
        h.str(layer.name());
        h.bool(layer.visible());
        h.bool(layer.locked());
        h.u8(layer.opacity());
        h.u8(layer.color().map_or(0, |color| color.saturating_add(1)));
        h.str(layer.blend().as_str());
        h.bool(layer.is_group());
        match layer.group() {
            Some(group) => {
                h.u8(1);
                h.str(group);
            }
            None => h.u8(0),
        }
    }

    h.u32(doc.frames().len() as u32);
    for frame in doc.frames() {
        h.str(frame.id());
        h.u32(frame.duration_ms());
    }

    h.u32(doc.tags().len() as u32);
    for tag in doc.tags() {
        h.str(tag.id());
        h.str(tag.name());
        h.str(tag.from());
        h.str(tag.to());
        let color = tag.color();
        h.u8(color.r);
        h.u8(color.g);
        h.u8(color.b);
        h.u8(color.a);
        h.str(tag.direction().as_str());
    }

    let mut cels: Vec<&Cel> = doc.cels().iter().collect();
    cels.sort_by(|a, b| {
        a.layer()
            .cmp(b.layer())
            .then_with(|| a.frame().cmp(b.frame()))
    });
    h.u32(cels.len() as u32);
    for cel in cels {
        h.str(cel.id());
        h.str(cel.layer());
        h.str(cel.frame());
        h.i32(cel.offset().x);
        h.i32(cel.offset().y);
        match cel.link_group() {
            Some(group) => {
                h.u8(1);
                h.str(group);
            }
            None => h.u8(0),
        }
        let image = doc
            .cel_image(cel.layer(), cel.frame())
            .unwrap_or_else(|| cel.image());
        h.u32(image.width());
        h.u32(image.height());
        h.bytes(image.data());
    }

    let palette = doc.palette();
    h.u32(palette.len() as u32);
    for color in palette.colors() {
        h.u8(color.r);
        h.u8(color.g);
        h.u8(color.b);
        h.u8(color.a);
    }
    // Only present metadata adds bytes, so pre- documents keep their hash.
    if let Some(name) = palette.name() {
        h.str("palette-name");
        h.str(name);
    }
    if let Some(columns) = palette.columns() {
        h.str("palette-columns");
        h.u8(columns);
    }

    h.u32(doc.unknown_assets().len() as u32);
    for (name, data) in doc.unknown_assets() {
        h.str(name);
        h.u32(data.len() as u32);
        h.bytes(data.as_slice());
    }

    h.finish()
}

/// Small length-prefixed byte writer over SHA-256.
struct Hasher(Sha256);

impl Default for Hasher {
    fn default() -> Self {
        Hasher(Sha256::new())
    }
}

impl Hasher {
    fn u8(&mut self, v: u8) {
        self.0.update([v]);
    }

    fn u32(&mut self, v: u32) {
        self.0.update(v.to_le_bytes());
    }

    fn i32(&mut self, v: i32) {
        self.0.update(v.to_le_bytes());
    }

    fn bool(&mut self, v: bool) {
        self.0.update([u8::from(v)]);
    }

    fn bytes(&mut self, bytes: &[u8]) {
        self.0.update(bytes);
    }

    fn str(&mut self, s: &str) {
        self.u32(s.len() as u32);
        self.bytes(s.as_bytes());
    }

    fn finish(self) -> String {
        hex(&self.0.finalize())
    }
}

const HEX: &[u8; 16] = b"0123456789abcdef";

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}
