//! CPU compositing golden tests and PNG encode/decode determinism.

use pixel_core::{Cel, Color, Document, Frame, IRect, IVec2, Image, Layer, SelectionMask, Size2};
use pixel_render::{
    decode_rgba8, encode_png, render_frame, render_frame_with_onion, render_frame_with_previews,
    render_rect, MovePreview, OnionStyle,
};

fn new_doc(width: u32, height: u32) -> Document {
    let mut doc = Document::new(Size2::new(width, height), "test").unwrap();
    doc.add_frame(Frame::new("F0").unwrap()).unwrap();
    doc
}

fn add_full_layer(doc: &mut Document, id: &str, color: Color, opacity: u8) {
    let (w, h) = (doc.canvas().width, doc.canvas().height);
    let img = Image::filled(w, h, color).unwrap();
    doc.add_layer(Layer::new(id, id).unwrap().with_opacity(opacity))
        .unwrap();
    doc.add_cel(Cel::new(format!("C_{id}"), id, "F0", img).unwrap())
        .unwrap();
}

#[test]
fn layer_order_and_transparent_source() {
    let mut doc = new_doc(2, 1);
    add_full_layer(&mut doc, "L1", Color::rgba(255, 0, 0, 255), 255);

    let mut img = Image::transparent(2, 1).unwrap();
    img.set_pixel(0, 0, Color::rgba(0, 255, 0, 255)).unwrap();
    doc.add_layer(Layer::new("L2", "L2").unwrap()).unwrap();
    doc.add_cel(Cel::new("C2", "L2", "F0", img).unwrap())
        .unwrap();

    let buf = render_frame(&doc, 0, false, 1).unwrap();
    assert_eq!(buf, vec![0, 255, 0, 255, 255, 0, 0, 255]);
}

#[test]
fn half_transparent_over_opaque() {
    let mut doc = new_doc(1, 1);
    add_full_layer(&mut doc, "L1", Color::rgba(255, 0, 0, 255), 255);

    let mut img = Image::transparent(1, 1).unwrap();
    img.set_pixel(0, 0, Color::rgba(0, 0, 255, 128)).unwrap();
    doc.add_layer(Layer::new("L2", "L2").unwrap()).unwrap();
    doc.add_cel(Cel::new("C2", "L2", "F0", img).unwrap())
        .unwrap();

    let buf = render_frame(&doc, 0, false, 1).unwrap();
    assert_eq!(buf, vec![127, 0, 128, 255]);
}

#[test]
fn layer_opacity_scales_source_alpha() {
    let mut doc = new_doc(1, 1);
    add_full_layer(&mut doc, "L1", Color::rgba(255, 255, 255, 255), 255);
    add_full_layer(&mut doc, "L2", Color::rgba(0, 0, 0, 255), 128);

    let buf = render_frame(&doc, 0, false, 1).unwrap();
    assert_eq!(buf, vec![127, 127, 127, 255]);
}

#[test]
fn hidden_layer_excluded_unless_requested() {
    let mut doc = new_doc(1, 1);
    add_full_layer(&mut doc, "L1", Color::rgba(255, 0, 0, 255), 255);

    doc.add_layer(Layer::new("L2", "L2").unwrap().with_visible(false))
        .unwrap();
    doc.add_cel(
        Cel::new(
            "C2",
            "L2",
            "F0",
            Image::filled(1, 1, Color::rgba(0, 255, 0, 255)).unwrap(),
        )
        .unwrap(),
    )
    .unwrap();

    assert_eq!(
        render_frame(&doc, 0, false, 1).unwrap(),
        vec![255, 0, 0, 255]
    );
    assert_eq!(
        render_frame(&doc, 0, true, 1).unwrap(),
        vec![0, 255, 0, 255]
    );
}

#[test]
fn offset_clips_to_canvas() {
    let mut doc = new_doc(2, 2);
    add_full_layer(&mut doc, "L1", Color::rgba(255, 0, 0, 255), 255);

    let img = Image::filled(2, 2, Color::rgba(0, 255, 0, 255)).unwrap();
    doc.add_layer(Layer::new("L2", "L2").unwrap()).unwrap();
    doc.add_cel(
        Cel::new("C2", "L2", "F0", img)
            .unwrap()
            .with_offset(IVec2::new(1, 0)),
    )
    .unwrap();

    let buf = render_frame(&doc, 0, false, 1).unwrap();
    let red = [255, 0, 0, 255];
    let green = [0, 255, 0, 255];
    let mut expected = Vec::new();
    for pixel in [red, green, red, green] {
        expected.extend_from_slice(&pixel);
    }
    assert_eq!(buf, expected);
}

#[test]
fn nearest_neighbor_scale_2x() {
    let mut doc = new_doc(2, 1);
    let mut img = Image::transparent(2, 1).unwrap();
    img.set_pixel(0, 0, Color::rgba(255, 0, 0, 255)).unwrap();
    img.set_pixel(1, 0, Color::rgba(0, 255, 0, 255)).unwrap();
    doc.add_layer(Layer::new("L1", "L1").unwrap()).unwrap();
    doc.add_cel(Cel::new("C1", "L1", "F0", img).unwrap())
        .unwrap();

    let buf = render_frame(&doc, 0, false, 2).unwrap();
    let expected = vec![
        255, 0, 0, 255, 255, 0, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255, 255, 0, 0, 255, 255, 0, 0,
        255, 0, 255, 0, 255, 0, 255, 0, 255,
    ];
    assert_eq!(buf, expected);
}

#[test]
fn export_alpha_is_preserved_without_checkerboard() {
    let mut doc = new_doc(1, 1);
    add_full_layer(&mut doc, "L1", Color::rgba(10, 20, 30, 128), 255);

    let buf = render_frame(&doc, 0, false, 1).unwrap();
    assert_eq!(buf, vec![10, 20, 30, 128]);

    let png = encode_png(1, 1, &buf).unwrap();
    let (w, h, decoded) = decode_rgba8(&png.bytes).unwrap();
    assert_eq!((w, h), (1, 1));
    assert_eq!(decoded, vec![10, 20, 30, 128]);
}

#[test]
fn empty_frame_is_fully_transparent() {
    let mut doc = new_doc(2, 2);
    add_full_layer(&mut doc, "L1", Color::rgba(0, 0, 0, 0), 255);
    let buf = render_frame(&doc, 0, false, 1).unwrap();
    assert_eq!(buf, vec![0u8; 16]);
}

#[test]
fn invalid_scale_and_frame_are_rejected() {
    let mut doc = new_doc(1, 1);
    add_full_layer(&mut doc, "L1", Color::rgba(255, 0, 0, 255), 255);

    assert!(render_frame(&doc, 0, false, 3).is_err());
    assert!(render_frame(&doc, 0, false, 0).is_err());
    assert!(render_frame(&doc, 99, false, 1).is_err());
}

#[test]
fn png_encoding_is_deterministic() {
    let rgba: Vec<u8> = (0..16).map(|i| i as u8).collect();
    let a = encode_png(2, 2, &rgba).unwrap();
    let b = encode_png(2, 2, &rgba).unwrap();
    assert_eq!(a.bytes, b.bytes);
    assert_eq!(a.pixel_hash, b.pixel_hash);
    assert_eq!(a.pixel_hash.len(), 64);

    let other: Vec<u8> = (0..16).map(|i| (i + 1) as u8).collect();
    assert_ne!(encode_png(2, 2, &other).unwrap().pixel_hash, a.pixel_hash);
}

// --- live preview -----------------------------------------------------------

#[test]
fn preview_on_a_lower_layer_is_occluded_by_an_upper_one() {
    use pixel_render::{render_frame_with_preview, Preview};

    let mut doc = new_doc(1, 1);
    add_full_layer(&mut doc, "L1", Color::rgba(0, 0, 0, 0), 255); // bottom, transparent
    add_full_layer(&mut doc, "L2", Color::rgba(255, 0, 0, 255), 255); // top, opaque red

    let preview = Preview {
        layer_id: "L1",
        points: &[(0, 0)],
        color: Color::rgba(0, 255, 0, 255),
        erase_strength: None,
    };
    let buf = render_frame_with_preview(&doc, 0, false, 1, Some(preview)).unwrap();
    // A stroke on the bottom layer must not show through the opaque top layer.
    assert_eq!(buf, vec![255, 0, 0, 255]);
}

#[test]
fn preview_on_the_top_layer_is_visible() {
    use pixel_render::{render_frame_with_preview, Preview};

    let mut doc = new_doc(1, 1);
    add_full_layer(&mut doc, "L1", Color::rgba(255, 0, 0, 255), 255);
    add_full_layer(&mut doc, "L2", Color::rgba(0, 0, 0, 0), 255);

    let preview = Preview {
        layer_id: "L2",
        points: &[(0, 0)],
        color: Color::rgba(0, 255, 0, 255),
        erase_strength: None,
    };
    let buf = render_frame_with_preview(&doc, 0, false, 1, Some(preview)).unwrap();
    assert_eq!(buf, vec![0, 255, 0, 255]);
}

#[test]
fn preview_on_a_hidden_layer_is_not_drawn() {
    use pixel_render::{render_frame_with_preview, Preview};

    let mut doc = new_doc(1, 1);
    add_full_layer(&mut doc, "L1", Color::rgba(255, 0, 0, 255), 255);
    doc.add_layer(Layer::new("L2", "L2").unwrap().with_visible(false))
        .unwrap();
    doc.add_cel(Cel::new("C2", "L2", "F0", Image::transparent(1, 1).unwrap()).unwrap())
        .unwrap();

    let preview = Preview {
        layer_id: "L2",
        points: &[(0, 0)],
        color: Color::rgba(0, 255, 0, 255),
        erase_strength: None,
    };
    let buf = render_frame_with_preview(&doc, 0, false, 1, Some(preview)).unwrap();
    assert_eq!(buf, vec![255, 0, 0, 255], "hidden layers must not preview");
}

#[test]
fn preview_eraser_reveals_the_layer_below() {
    use pixel_render::{render_frame_with_preview, Preview};

    let mut doc = new_doc(1, 1);
    add_full_layer(&mut doc, "L1", Color::rgba(255, 0, 0, 255), 255);
    add_full_layer(&mut doc, "L2", Color::rgba(0, 255, 0, 255), 255);

    let preview = Preview {
        layer_id: "L2",
        points: &[(0, 0)],
        color: Color::rgba(0, 0, 0, 0), // eraser
        erase_strength: None,
    };
    let buf = render_frame_with_preview(&doc, 0, false, 1, Some(preview)).unwrap();
    assert_eq!(
        buf,
        vec![255, 0, 0, 255],
        "eraser preview must reveal the layer below"
    );
}

#[test]
fn preview_partial_erase_reduces_alpha_instead_of_clearing() {
    use pixel_render::{render_frame_with_preview, Preview};

    let mut doc = new_doc(1, 1);
    add_full_layer(&mut doc, "L1", Color::rgba(255, 0, 0, 255), 255);

    let preview = Preview {
        layer_id: "L1",
        points: &[(0, 0)],
        color: Color::rgba(0, 0, 0, 0),
        erase_strength: Some(128),
    };
    let buf = render_frame_with_preview(&doc, 0, false, 1, Some(preview)).unwrap();
    assert_eq!(
        buf,
        vec![255, 0, 0, 127],
        "partial erase preview must match the commit alpha"
    );
}

#[test]
fn preview_honours_the_cel_offset() {
    use pixel_render::{render_frame_with_preview, Preview};

    // Canvas 2×1; the only layer's cel is shifted one pixel to the right.
    let mut doc = new_doc(2, 1);
    let mut img = Image::transparent(2, 1).unwrap();
    img.set_pixel(0, 0, Color::rgba(255, 0, 0, 255)).unwrap();
    doc.add_layer(Layer::new("L1", "L1").unwrap()).unwrap();
    doc.add_cel(
        Cel::new("C1", "L1", "F0", img)
            .unwrap()
            .with_offset(IVec2::new(1, 0)),
    )
    .unwrap();

    // The preview grows the cel to cover canvas pixel 0 (image pixel -1 before
    // growth) instead of dropping it, so both canvas pixels show the stroke.
    let preview = Preview {
        layer_id: "L1",
        points: &[(0, 0), (1, 0)],
        color: Color::rgba(0, 255, 0, 255),
        erase_strength: None,
    };
    let buf = render_frame_with_preview(&doc, 0, false, 1, Some(preview)).unwrap();
    assert_eq!(buf, vec![0, 255, 0, 255, 0, 255, 0, 255]);
}

#[test]
fn preview_outside_a_moved_cel_is_visible() {
    use pixel_render::{render_frame_with_preview, Preview};

    // Canvas 2×2; the cel is shifted down so canvas row 0 is outside it.
    let mut doc = new_doc(2, 2);
    let mut img = Image::transparent(2, 2).unwrap();
    img.set_pixel(0, 0, Color::rgba(255, 0, 0, 255)).unwrap();
    doc.add_layer(Layer::new("L1", "L1").unwrap()).unwrap();
    doc.add_cel(
        Cel::new("C1", "L1", "F0", img)
            .unwrap()
            .with_offset(IVec2::new(0, 1)),
    )
    .unwrap();

    // Without the preview the top row is empty.
    let plain = render_frame_with_preview(&doc, 0, false, 1, None).unwrap();
    assert_eq!(&plain[0..4], &[0, 0, 0, 0]);

    // With the preview, painting in the previously dead row is visible.
    let preview = Preview {
        layer_id: "L1",
        points: &[(1, 0)],
        color: Color::rgba(0, 255, 0, 255),
        erase_strength: None,
    };
    let buf = render_frame_with_preview(&doc, 0, false, 1, Some(preview)).unwrap();
    assert_eq!(&buf[4..8], &[0, 255, 0, 255]);
    // The original pixel keeps its canvas position (0, 1).
    assert_eq!(&buf[8..12], &[255, 0, 0, 255]);
}

// ---- PNG decode limits  --------------------------------------------

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in bytes {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

fn png_chunk(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(payload);
    let mut crc_input = Vec::with_capacity(4 + payload.len());
    crc_input.extend_from_slice(kind);
    crc_input.extend_from_slice(payload);
    out.extend_from_slice(&crc32(&crc_input).to_be_bytes());
    out
}

/// A PNG carrying a declared size but no pixel data: enough for `read_info`,
/// so it costs nothing to build even for giant dimensions.
fn png_with_declared_size(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]); // 8-bit RGBA, deflate, no filter, no interlace
    out.extend_from_slice(&png_chunk(b"IHDR", &ihdr));
    out.extend_from_slice(&png_chunk(b"IDAT", &[]));
    out.extend_from_slice(&png_chunk(b"IEND", &[]));
    out
}

#[test]
fn decode_rejects_oversized_png_dimensions_before_allocation() {
    for (w, h) in [(100_000, 100_000), (1025, 4), (4, 1025)] {
        let data = png_with_declared_size(w, h);
        assert!(
            matches!(
                decode_rgba8(&data),
                Err(pixel_core::Error::InvalidArgument(_))
            ),
            "{w}x{h} should be rejected"
        );
    }
}

#[test]
fn decode_accepts_maximum_cel_png() {
    let rgba = vec![3u8; 1024 * 1024 * 4];
    let png = encode_png(1024, 1024, &rgba).unwrap();
    let (w, h, decoded) = decode_rgba8(&png.bytes).unwrap();
    assert_eq!((w, h), (1024, 1024));
    assert_eq!(decoded.len(), rgba.len());
    assert_eq!(&decoded[..32], &rgba[..32]);
}

/// Insert `chunk` right after the IHDR chunk (signature + 25-byte IHDR).
fn insert_after_ihdr(mut png: Vec<u8>, chunk: Vec<u8>) -> Vec<u8> {
    let at = 8 + 25;
    png.splice(at..at, chunk);
    png
}

#[test]
fn decode_ignores_oversized_text_chunk() {
    let rgba = vec![0u8; 4 * 4 * 4];
    let png = encode_png(4, 4, &rgba).unwrap().bytes;
    // A tEXt chunk larger than the decoder budget must be skipped, not
    // inflated; the image itself still decodes.
    let budget = pixel_core::MAX_CEL_PIXELS as usize * 8;
    let mut text = Vec::with_capacity(budget + 1);
    text.extend_from_slice(b"Comment\0");
    text.resize(budget + 1, b'a');
    let data = insert_after_ihdr(png, png_chunk(b"tEXt", &text));

    let (w, h, decoded) = decode_rgba8(&data).unwrap();
    assert_eq!((w, h), (4, 4));
    assert_eq!(decoded.len(), 4 * 4 * 4);
}

#[test]
fn move_preview_translates_pixels_without_committing() {
    let mut doc = new_doc(4, 1);
    doc.add_layer(Layer::new("L1", "L1").unwrap()).unwrap();
    let mut img = Image::transparent(4, 1).unwrap();
    img.set_pixel(1, 0, Color::rgba(255, 0, 0, 255)).unwrap();
    img.set_pixel(2, 0, Color::rgba(0, 0, 255, 255)).unwrap();
    doc.add_cel(Cel::new("C1", "L1", "F0", img).unwrap())
        .unwrap();

    let preview = MovePreview {
        layer_id: "L1",
        rect: IRect::new(1, 0, 1, 1),
        selection: None,
        dx: 2,
        dy: 0,
    };
    let moved = render_frame_with_previews(&doc, 0, false, 1, None, Some(preview)).unwrap();

    assert_eq!(&moved[4..8], &[0, 0, 0, 0], "source pixel not cleared");
    assert_eq!(&moved[8..12], &[0, 0, 255, 255], "unselected pixel changed");
    assert_eq!(&moved[12..16], &[255, 0, 0, 255], "preview target missing");

    // The document itself is untouched until the command is dispatched.
    let plain = render_frame(&doc, 0, false, 1).unwrap();
    assert_eq!(&plain[4..8], &[255, 0, 0, 255]);
}

#[test]
fn move_preview_respects_a_nonrectangular_mask() {
    let mut doc = new_doc(5, 1);
    doc.add_layer(Layer::new("L1", "L1").unwrap()).unwrap();
    let mut img = Image::transparent(5, 1).unwrap();
    img.set_pixel(1, 0, Color::rgba(255, 0, 0, 255)).unwrap();
    img.set_pixel(2, 0, Color::rgba(0, 0, 255, 255)).unwrap();
    doc.add_cel(Cel::new("C1", "L1", "F0", img).unwrap())
        .unwrap();

    let mask = SelectionMask::from_points(IRect::new(1, 0, 2, 1), &[(1, 0)]).unwrap();
    let preview = MovePreview {
        layer_id: "L1",
        rect: IRect::new(1, 0, 2, 1),
        selection: Some(&mask),
        dx: 2,
        dy: 0,
    };
    let moved = render_frame_with_previews(&doc, 0, false, 1, None, Some(preview)).unwrap();

    assert_eq!(
        &moved[4..8],
        &[0, 0, 0, 0],
        "masked source pixel not cleared"
    );
    assert_eq!(
        &moved[8..12],
        &[0, 0, 255, 255],
        "unselected blue pixel moved"
    );
    assert_eq!(&moved[12..16], &[255, 0, 0, 255], "masked target missing");
    assert_eq!(
        &moved[16..20],
        &[0, 0, 0, 0],
        "unselected blue target overwritten"
    );
}

#[test]
fn onion_skins_tint_neighbours_and_sit_under_the_current_frame() {
    let mut doc = new_doc(3, 1);
    doc.add_frame(Frame::new("F1").unwrap()).unwrap();
    doc.add_frame(Frame::new("F2").unwrap()).unwrap();
    doc.add_layer(Layer::new("L1", "L1").unwrap()).unwrap();

    let mut img0 = Image::transparent(3, 1).unwrap();
    img0.set_pixel(0, 0, Color::rgb(200, 0, 0)).unwrap();
    doc.add_cel(Cel::new("C0", "L1", "F0", img0).unwrap())
        .unwrap();
    let mut img1 = Image::transparent(3, 1).unwrap();
    img1.set_pixel(1, 0, Color::rgb(0, 200, 0)).unwrap();
    doc.add_cel(Cel::new("C1", "L1", "F1", img1).unwrap())
        .unwrap();
    let mut img2 = Image::transparent(3, 1).unwrap();
    img2.set_pixel(2, 0, Color::rgb(0, 0, 200)).unwrap();
    doc.add_cel(Cel::new("C2", "L1", "F2", img2).unwrap())
        .unwrap();

    let onion = OnionStyle {
        before: 1,
        after: 1,
        previous: Color::rgb(255, 0, 0),
        next: Color::rgb(0, 0, 255),
        alpha: 255,
        layer_index: None,
        wrap: false,
    };
    let buf = render_frame_with_onion(&doc, 1, false, 1, None, None, Some(onion)).unwrap();
    assert_eq!(&buf[0..4], &[255, 0, 0, 255], "previous ghost not red");
    assert_eq!(&buf[4..8], &[0, 200, 0, 255], "current pixel changed");
    assert_eq!(&buf[8..12], &[0, 0, 255, 255], "next ghost not blue");

    // Without onion the neighbours are absent.
    let plain = render_frame(&doc, 1, false, 1).unwrap();
    assert_eq!(&plain[0..4], &[0, 0, 0, 0]);
    assert_eq!(&plain[8..12], &[0, 0, 0, 0]);

    // An opaque current pixel hides the ghost beneath it.
    let mut covered = new_doc(3, 1);
    covered.add_frame(Frame::new("F1").unwrap()).unwrap();
    covered.add_frame(Frame::new("F2").unwrap()).unwrap();
    covered.add_layer(Layer::new("L1", "L1").unwrap()).unwrap();
    let mut before = Image::transparent(3, 1).unwrap();
    before.set_pixel(0, 0, Color::rgb(200, 0, 0)).unwrap();
    covered
        .add_cel(Cel::new("C0", "L1", "F0", before).unwrap())
        .unwrap();
    let mut current = Image::transparent(3, 1).unwrap();
    current.set_pixel(0, 0, Color::rgb(255, 255, 255)).unwrap();
    current.set_pixel(1, 0, Color::rgb(0, 200, 0)).unwrap();
    covered
        .add_cel(Cel::new("C1", "L1", "F1", current).unwrap())
        .unwrap();
    let mut after = Image::transparent(3, 1).unwrap();
    after.set_pixel(2, 0, Color::rgb(0, 0, 200)).unwrap();
    covered
        .add_cel(Cel::new("C2", "L1", "F2", after).unwrap())
        .unwrap();

    let buf = render_frame_with_onion(&covered, 1, false, 1, None, None, Some(onion)).unwrap();
    assert_eq!(
        &buf[0..4],
        &[255, 255, 255, 255],
        "current pixel did not cover the ghost"
    );
    assert_eq!(&buf[8..12], &[0, 0, 255, 255]);
}

#[test]
fn onion_before_after_and_wrap_follow_the_config() {
    let mut doc = new_doc(4, 1);
    for id in ["F1", "F2", "F3"] {
        doc.add_frame(Frame::new(id).unwrap()).unwrap();
    }
    doc.add_layer(Layer::new("L1", "L1").unwrap()).unwrap();
    for (index, frame) in ["F0", "F1", "F2", "F3"].iter().enumerate() {
        let mut img = Image::transparent(4, 1).unwrap();
        img.set_pixel(index as u32, 0, Color::rgb(200, 200, 200))
            .unwrap();
        doc.add_cel(Cel::new(format!("C{index}"), "L1", *frame, img).unwrap())
            .unwrap();
    }

    let onion = OnionStyle {
        before: 3,
        after: 0,
        previous: Color::rgb(255, 0, 0),
        next: Color::rgb(0, 0, 255),
        alpha: 255,
        layer_index: None,
        wrap: false,
    };
    let buf = render_frame_with_onion(&doc, 3, false, 1, None, None, Some(onion)).unwrap();
    for index in 0..3 {
        assert_eq!(&buf[index * 4..index * 4 + 4], &[255, 0, 0, 255]);
    }
    assert_eq!(&buf[12..16], &[200, 200, 200, 255], "current frame changed");

    let none = OnionStyle {
        before: 0,
        after: 0,
        ..onion
    };
    let buf = render_frame_with_onion(&doc, 3, false, 1, None, None, Some(none)).unwrap();
    for index in 0..3 {
        assert_eq!(&buf[index * 4..index * 4 + 4], &[0, 0, 0, 0]);
    }

    let wrapped = OnionStyle {
        before: 1,
        after: 0,
        wrap: true,
        ..onion
    };
    let buf = render_frame_with_onion(&doc, 0, false, 1, None, None, Some(wrapped)).unwrap();
    assert_eq!(&buf[0..4], &[200, 200, 200, 255], "current frame changed");
    assert_eq!(
        &buf[12..16],
        &[255, 0, 0, 255],
        "wrap missed the last frame"
    );
}

#[test]
fn render_rect_matches_the_full_frame_region() {
    let mut doc = new_doc(8, 8);
    add_full_layer(&mut doc, "L1", Color::rgba(255, 0, 0, 255), 255);
    // A second layer with an offset and a transparent pixel, so clipping and
    // offsets are exercised rather than just a solid fill.
    let mut img = Image::transparent(4, 4).unwrap();
    img.set_pixel(1, 1, Color::rgba(0, 255, 0, 128)).unwrap();
    doc.add_layer(Layer::new("L2", "L2").unwrap()).unwrap();
    doc.add_cel(
        Cel::new("C2", "L2", "F0", img)
            .unwrap()
            .with_offset(IVec2::new(2, 3)),
    )
    .unwrap();

    let full = render_frame(&doc, 0, false, 1).unwrap();
    let rect = IRect::new(2, 2, 5, 4);
    let part = render_rect(&doc, 0, rect, false).unwrap();
    assert_eq!(part.len(), 5 * 4 * 4);

    for y in 0..rect.height {
        for x in 0..rect.width {
            let src = (((rect.y + y as i32) as usize * 8) + (rect.x + x as i32) as usize) * 4;
            let dst = ((y as usize * rect.width as usize) + x as usize) * 4;
            assert_eq!(
                &part[dst..dst + 4],
                &full[src..src + 4],
                "pixel ({x}, {y}) differs"
            );
        }
    }

    // A fully clipped rect is empty, not an error.
    assert!(render_rect(&doc, 0, IRect::new(20, 20, 4, 4), false)
        .unwrap()
        .is_empty());
}

#[test]
fn blend_modes_match_the_core_formula() {
    let mut doc = new_doc(1, 1);
    add_full_layer(&mut doc, "L1", Color::rgb(200, 100, 50), 255);
    doc.add_layer(
        Layer::new("L2", "L2")
            .unwrap()
            .with_blend(pixel_core::BlendMode::Multiply),
    )
    .unwrap();
    doc.add_cel(
        Cel::new(
            "C2",
            "L2",
            "F0",
            Image::filled(1, 1, Color::rgb(128, 128, 128)).unwrap(),
        )
        .unwrap(),
    )
    .unwrap();

    let buf = render_frame(&doc, 0, false, 1).unwrap();
    assert_eq!(buf, vec![100, 50, 25, 255]);
}

#[test]
fn group_opacity_applies_to_the_composited_group_buffer() {
    let mut doc = new_doc(1, 1);
    add_full_layer(&mut doc, "L1", Color::rgb(255, 0, 0), 255);
    doc.add_layer(Layer::new_group("G", "Group").unwrap().with_opacity(128))
        .unwrap();
    doc.add_layer(Layer::new("L2", "L2").unwrap()).unwrap();
    doc.add_layer(Layer::new("L3", "L3").unwrap()).unwrap();
    doc.set_layer_group("L2", Some("G")).unwrap();
    doc.set_layer_group("L3", Some("G")).unwrap();
    doc.add_cel(
        Cel::new(
            "C2",
            "L2",
            "F0",
            Image::filled(1, 1, Color::rgb(0, 0, 255)).unwrap(),
        )
        .unwrap(),
    )
    .unwrap();
    doc.add_cel(
        Cel::new(
            "C3",
            "L3",
            "F0",
            Image::filled(1, 1, Color::rgb(0, 255, 0)).unwrap(),
        )
        .unwrap(),
    )
    .unwrap();

    let buf = render_frame(&doc, 0, false, 1).unwrap();
    assert_eq!(buf, vec![127, 128, 0, 255]);

    let rect = render_rect(&doc, 0, IRect::new(0, 0, 1, 1), false).unwrap();
    assert_eq!(rect, buf);
}

#[test]
fn normal_low_alpha_matches_the_old_rounding() {
    let mut doc = new_doc(1, 1);
    for id in ["L1", "L2"] {
        let mut img = Image::transparent(1, 1).unwrap();
        img.set_pixel(0, 0, Color::rgba(255, 255, 255, 1)).unwrap();
        doc.add_layer(Layer::new(id, id).unwrap()).unwrap();
        doc.add_cel(Cel::new(format!("C_{id}"), id, "F0", img).unwrap())
            .unwrap();
    }
    let buf = render_frame(&doc, 0, false, 1).unwrap();
    assert_eq!(buf, vec![255, 255, 255, 1]);
}

#[test]
fn every_blend_mode_matches_its_separable_function() {
    for mode in pixel_core::BlendMode::ALL {
        let mut doc = new_doc(1, 1);
        add_full_layer(&mut doc, "L1", Color::rgb(200, 100, 50), 255);
        doc.add_layer(Layer::new("L2", "L2").unwrap().with_blend(mode))
            .unwrap();
        doc.add_cel(
            Cel::new(
                "C2",
                "L2",
                "F0",
                Image::filled(1, 1, Color::rgb(128, 128, 128)).unwrap(),
            )
            .unwrap(),
        )
        .unwrap();
        let buf = render_frame(&doc, 0, false, 1).unwrap();
        let expected = mode.blend([200, 100, 50], [128, 128, 128]);
        assert_eq!(&buf[..3], &expected, "mode {:?}", mode);
        assert_eq!(buf[3], 255);
    }
}

#[test]
fn group_blend_applies_to_the_group_buffer() {
    let mut doc = new_doc(1, 1);
    add_full_layer(&mut doc, "L1", Color::rgb(200, 100, 50), 255);
    doc.add_layer(
        Layer::new_group("G", "Group")
            .unwrap()
            .with_blend(pixel_core::BlendMode::Multiply),
    )
    .unwrap();
    doc.add_layer(Layer::new("L2", "L2").unwrap()).unwrap();
    doc.set_layer_group("L2", Some("G")).unwrap();
    doc.add_cel(
        Cel::new(
            "C2",
            "L2",
            "F0",
            Image::filled(1, 1, Color::rgb(128, 128, 128)).unwrap(),
        )
        .unwrap(),
    )
    .unwrap();
    let buf = render_frame(&doc, 0, false, 1).unwrap();
    assert_eq!(buf, vec![100, 50, 25, 255]);
}

#[test]
fn public_scoped_compositor_matches_the_renderer() {
    let mut doc = new_doc(2, 2);
    add_full_layer(&mut doc, "L1", Color::rgb(255, 0, 0), 255);
    doc.add_layer(
        Layer::new_group("G", "Group")
            .unwrap()
            .with_opacity(128)
            .with_blend(pixel_core::BlendMode::Multiply),
    )
    .unwrap();
    doc.add_layer(Layer::new("L2", "L2").unwrap()).unwrap();
    doc.set_layer_group("L2", Some("G")).unwrap();
    doc.add_cel(
        Cel::new(
            "C2",
            "L2",
            "F0",
            Image::filled(2, 2, Color::rgba(0, 0, 255, 180)).unwrap(),
        )
        .unwrap(),
    )
    .unwrap();

    let rendered = render_frame(&doc, 0, false, 1).unwrap();
    let composed = pixel_ops::compose_frame(&doc, "F0", IRect::new(0, 0, 2, 2), false).unwrap();
    assert_eq!(composed.data(), rendered);
}

#[test]
fn public_compositor_matches_rect_hidden_and_nested_group_rendering() {
    let mut doc = new_doc(4, 4);
    doc.add_layer(Layer::new("L1", "Base").unwrap()).unwrap();
    doc.add_cel(
        Cel::new(
            "C1",
            "L1",
            "F0",
            Image::filled(4, 4, Color::rgb(200, 10, 10)).unwrap(),
        )
        .unwrap(),
    )
    .unwrap();
    doc.add_layer(
        Layer::new_group("G", "Outer")
            .unwrap()
            .with_opacity(160)
            .with_blend(pixel_core::BlendMode::Screen),
    )
    .unwrap();
    doc.add_layer(Layer::new_group("G2", "Inner").unwrap().with_opacity(200))
        .unwrap();
    doc.set_layer_group("G2", Some("G")).unwrap();
    doc.add_layer(Layer::new("L2", "Child").unwrap()).unwrap();
    doc.set_layer_group("L2", Some("G2")).unwrap();
    doc.add_cel(
        Cel::new(
            "C2",
            "L2",
            "F0",
            Image::filled(4, 4, Color::rgba(0, 0, 220, 170)).unwrap(),
        )
        .unwrap(),
    )
    .unwrap();
    doc.add_layer(Layer::new("L3", "Hidden").unwrap().with_visible(false))
        .unwrap();
    doc.add_cel(
        Cel::new(
            "C3",
            "L3",
            "F0",
            Image::filled(4, 4, Color::rgb(0, 240, 0)).unwrap(),
        )
        .unwrap(),
    )
    .unwrap();

    for include_hidden in [false, true] {
        let rect = IRect::new(1, 1, 2, 2);
        let rendered = render_rect(&doc, 0, rect, include_hidden).unwrap();
        let composed = pixel_ops::compose_frame(&doc, "F0", rect, include_hidden).unwrap();
        assert_eq!(
            composed.data(),
            rendered,
            "rect parity, hidden={include_hidden}"
        );
    }
}

#[test]
fn composite_background_preserves_partial_alpha() {
    let base = [0u8, 0, 255, 128];
    let composed = pixel_render::composite_background(&base, Color::rgba(255, 0, 0, 128));
    assert_eq!(composed, vec![85, 0, 170, 192]);
    let transparent = pixel_render::composite_background(&base, Color::rgba(255, 0, 0, 0));
    assert_eq!(transparent, base.to_vec());
}
